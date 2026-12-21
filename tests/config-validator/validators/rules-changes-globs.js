// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The trailing-`**` pin (#2039): in `rules:changes`, a glob whose last
// segment is exactly `**` matches ONE path segment, not a subtree —
// GitLab evaluates these globs with Ruby File.fnmatch
// (FNM_PATHNAME | FNM_DOTMATCH | FNM_EXTGLOB), where a trailing `**` is
// an ordinary `*`. The form that covers the whole tree ends in `**/*`.
// Two `rules:changes` entries shipped that way and silently skipped the
// gated jobs on subdirectory-only changes; this validator keeps the
// class out of the pipeline for good.
//
// Scoped to `changes:` blocks ONLY (rules: and workflow: rules): the
// same spelling appears in other settings (SAST_EXCLUDED_PATHS and
// friends) whose engines have different semantics — a trailing `**`
// there is not this trap.

const yaml = require('yaml');

/**
 * The `changes` entries of one rules-shaped node: the bare string list,
 * or the `paths:` list inside it. Non-list shapes are ignored.
 *
 * @param {unknown} changes - The parsed `changes` value
 * @returns {string[]} The glob entries as written
 */
function changesEntries(changes) {
  if (Array.isArray(changes)) return changes.filter((e) => typeof e === 'string');
  if (changes && typeof changes === 'object' && Array.isArray(changes.paths)) {
    return changes.paths.filter((e) => typeof e === 'string');
  }
  return [];
}

/**
 * Does this glob end in a bare `**` segment — the one-segment trap —
 * under any brace expansion of it?
 *
 * @param {string} glob - The entry as written in the pipeline
 * @param {(pattern: string) => string[]} expandBraces - The matcher's brace expander
 * @returns {boolean} True when at least one expansion ends in `**`
 */
function endsInBareDoubleStar(glob, expandBraces) {
  return expandBraces(glob).some((expanded) => expanded.split('/').pop() === '**');
}

/**
 * Every `rules:changes` entry of the pipeline that ends in a bare `**`.
 *
 * @param {string} ciYamlText - The raw text of .gitlab-ci.yml
 * @param {(pattern: string) => string[]} expandBraces - The matcher's brace expander
 * @returns {Array<{job: string, glob: string}>} One finding per offending entry
 */
function findTrailingDoubleStarGlobs(ciYamlText, expandBraces) {
  // The pipeline carries dozens of legitimate YAML anchors; the yaml
  // package's default alias budget reads them as an exhaustion attack.
  const doc = yaml.parse(ciYamlText, { maxAliasCount: 10000 });
  if (!doc || typeof doc !== 'object') return [];
  const findings = [];
  for (const [job, body] of Object.entries(doc)) {
    if (!body || typeof body !== 'object') continue;
    const stack = [body];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        node.forEach((item) => {
          if (item && typeof item === 'object') stack.push(item);
        });
        continue;
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === 'changes') {
          for (const glob of changesEntries(value)) {
            if (endsInBareDoubleStar(glob, expandBraces)) findings.push({ job, glob });
          }
        } else if (value && typeof value === 'object') {
          stack.push(value);
        }
      }
    }
  }
  return findings;
}

module.exports = { findTrailingDoubleStarGlobs };
