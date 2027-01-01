#!/usr/bin/env node
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// W5.2 (ADR okf-046 G9) — the STAGED, READ-ONLY YAML 1.1 → 1.2 corpus audit.
//
// The js-yaml 3 → 4 migration changes what a few YAML-1.1 forms MEAN when
// parsed. Before the new engine serves real corpora, this script walks a set
// of .md documents (fixture trees, or an exported bundle tree) and parses
// EVERY document with BOTH REAL ENTRY POINTS, reporting every value whose
// TYPE or deep-equality differs:
//
//   node scripts/audit-yaml11-12.js data/okf/smoke-test/kenya-bundle [more paths...]
//   node scripts/audit-yaml11-12.js /tmp/exported-bundle/
//
// Exit codes: 0 = no diffs found (the corpus is 1.2-clean), 1 = diffs found
// (read the report — each one is a value whose meaning changes on re-parse),
// 2 = usage error. The script NEVER writes: parsing only, no serialization,
// no store access — the corpus it sees is whatever the operator hands it.
//
// The engine pair runs through the REAL entry points, not mirrors — the
// audit certifies the migration, so it must measure what import measures
// (the /simplify altitude round: a mirrored engine + hand-rolled fence
// slicing is an unverified instrument, and the hand-rolled selector missed
// `---json` documents entirely):
//   old side — gray-matter directly (js-yaml 3 safeLoad), the code-executing
//     engines disabled (the adapter's barrier 2 — this script's whole
//     purpose IS the legacy engine, and a `---js` corpus document must not
//     eval in its process);
//   new side — safeMatter (src/adapters/frontmatter/safe-frontmatter.js),
//     the same seam import uses: the §4 YAML 1.2 CORE engine, the language
//     whitelist, fence detection and the #2033 four-dash rule all included.
// The offset-less-classification verdict comes from the ONE timestamp
// parser (src/domain/timestamps.js — pure builtins, R1-clean), whose
// grammar the W2.3 runtime actually enforces (a space-separated
// `2026-06-01 11:00` is no-offset too; a hand-rolled regex here already
// drifted from that grammar once).

'use strict';

const fs = require('fs');
const path = require('path');

const matter = require('gray-matter'); // js-yaml 3 — the OLD engine, exactly as served today
const { safeMatter } = require('../src/adapters/frontmatter/safe-frontmatter');
const { parseTimestamp } = require('../src/domain/timestamps');

// The engine-disablement the old leg needs: identical belt to the adapter's
// safeOptions, minus the data languages (this leg wants the LEGACY yaml
// engine, which safe-frontmatter would refuse to hand out).
const LEGACY_ENGINE_BARRIER = {
  engines: { js: false, javascript: false, coffee: false, coffeescript: false, cson: false }
};

function walkMd(dir, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walkMd(full, acc);
    } else if (entry.name.toLowerCase().endsWith('.md')) {
      acc.push(full);
    }
  }
  return acc;
}

/** Classify a diff the report can act on: does the VALUE's meaning change? */
function diffValue(a, b) {
  if (a === b) return null;
  if (a instanceof Date && b instanceof Date) return null;
  // A Date artifact vs its ISO string: the MEANING is the same instant —
  // normalize the Date to ISO and re-compare before calling it a diff.
  if (a instanceof Date && typeof b === 'string') {
    // The meaning-CHANGED class instant equality would miss: an OFFSET-LESS
    // date-time (`at: 2026-06-01T11:00:00`, or the space-separated form) was
    // a Date under 1.1 (instant, current-able) and is now a string the W2.3
    // parser classifies `no-offset` (never current). Whatever the strings
    // say, the MEANING moved — always report it; never consult
    // host-timezone-dependent instant equality for this class.
    const ts = parseTimestamp(b);
    if (!ts.ok && ts.reason === 'no-offset') {
      return {
        old: a.toISOString(),
        now: b,
        note: 'offset-less datetime: a Date before, a never-current string now'
      };
    }
    if (a.toISOString() === b) return null;
    return { old: a.toISOString(), now: b };
  }
  if (typeof a === 'number' && typeof b === 'number') return null;
  return { old: a, now: b };
}

function deepDiff(a, b, trail, out) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      out.push({ key: trail.join('.'), ...diffValue(a, b) });
      return;
    }
    a.forEach((v, i) => deepDiff(v, b[i], [...trail, i], out));
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      if (!(k in a) || !(k in b)) {
        out.push({ key: [...trail, k].join('.'), old: a[k], now: b[k], onlyIn: k in a ? 'old' : 'new' });
      } else {
        deepDiff(a[k], b[k], [...trail, k], out);
      }
    }
    return;
  }
  const d = diffValue(a, b);
  if (d) out.push({ key: trail.join('.'), ...d });
}

/** "The document carries a front matter block at all" — documents WITHOUT one
 * parse to {} on BOTH sides (nothing to compare); the four-dash shape gray-
 * matter treats as content included. Mirrors declaredLanguage's rule, kept
 * ONLY as a skip guard: both engines still see the raw document below. */
function hasFrontMatter(content) {
  const text = String(content).replace(/^\uFEFF/, '');
  return text.startsWith('---') && text.charAt(3) !== '-' && text.includes('\n---', text.indexOf('\n') + 1);
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error('usage: node scripts/audit-yaml11-12.js <dir-or-file.md> [more...]');
    process.exit(2);
  }
  const files = [];
  for (const arg of args) {
    let stat;
    try {
      stat = fs.statSync(arg);
    } catch (e) {
      // A typo'd path must not look like a diffs-found run (exit 1): the
      // header documents 2 as the usage-error code.
      console.error('cannot read ' + arg + ': ' + e.message);
      process.exit(2);
    }
    if (stat.isDirectory()) walkMd(arg, files);
    else files.push(arg);
  }
  let audited = 0;
  let dirty = 0;
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    if (!hasFrontMatter(content)) continue;
    let oldV;
    let newV;
    let oldErr = null;
    let newErr = null;
    try {
      oldV = matter(content, LEGACY_ENGINE_BARRIER).data;
    } catch (e) {
      oldErr = e.message;
    }
    try {
      newV = safeMatter(content).data;
    } catch (e) {
      newErr = e.message;
    }
    audited += 1;
    if (oldErr || newErr) {
      dirty += 1;
      console.log(`PARSE-ERROR ${file}`);
      if (oldErr) console.log(`  old engine: ${oldErr}`);
      if (newErr) console.log(`  new engine: ${newErr}  <- a v0.2 document that must be fixed before re-import`);
      continue;
    }
    const diffs = [];
    deepDiff(oldV, newV, [], diffs);
    if (diffs.length) {
      dirty += 1;
      console.log(`DIFF ${file}`);
      for (const d of diffs)
        console.log(
          `  ${d.key}: ${JSON.stringify(d.old)} -> ${JSON.stringify(d.now)}${
            d.note ? ` (${d.note})` : d.onlyIn ? ` (only in ${d.onlyIn})` : ''
          }`
        );
    }
  }
  console.log(
    `\naudited ${audited} front-matter documents over ${files.length} file(s); ${dirty} with meaning changes or parse differences`
  );
  process.exit(dirty ? 1 : 0);
}

main();
