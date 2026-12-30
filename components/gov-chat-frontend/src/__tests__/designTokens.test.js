// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// Design-token guard (!1069).
//
// FrontmatterPanel.vue and ConceptEditor.vue styled against a `--color-*`
// vocabulary that the design system never defined: `--color-surface-base`,
// `--color-surface-raised`, `--color-text`, `--color-text-muted`,
// `--color-text-faint`, `--color-border`, `--color-border-subtle`. An
// undefined custom property in a declaration is invalid at computed-value
// time, so the declaration falls back to its initial value — which is why the
// frontmatter panel rendered saved tags as INVISIBLE in dark mode while the
// data was intact underneath. ConceptEditor had the same phantoms but with
// hardcoded light-mode fallbacks (`#fff`, `#999`), so it rendered visible but
// wrong in dark mode.
//
// This test reads the real token definitions and fails on any `var(--x)` in a
// component whose `--x` is not among them. A phantom token is invisible in
// review because it looks like ordinary styling; it is only observable by
// resolving the reference, which is what this does.

const fs = require('fs');
const path = require('path');

const {
  styleBlocks,
  withoutScriptsAndComments,
  cleanStyleBlocks,
  cssText,
  spacingDeclarations,
  elementsOf,
  templateOf
} = require('./helpers/cssSource');
const { sourceFiles } = require('./helpers/sourceFiles');

const SRC = path.resolve(__dirname, '..');
// The global token definitions moved to the runtime-config location (main's
// theme rework, 2026-10): public/config/theme-variables.css is the file the
// config-loader serves at runtime — and the authoritative definition source
// this guard reads. The old src/theme-variables.css no longer exists.
const THEME_VARS = path.resolve(SRC, '..', 'public', 'config', 'theme-variables.css');
// The token-definition grammar shared by every definition scan below (the
// theme file and the scoped overrides): `--name:` — one declaration, so the
// sites cannot drift. matchAll clones the regex per call, so the /g flag
// carries no state between scans.
const CUSTOM_PROPERTY_DEF = /(--[a-zA-Z0-9-]+)\s*:/g;
// CSS function names are case-insensitive: VAR( resolves like var( — the
// same rule withoutVar applies to the values.
const VAR_REFERENCE = /var\(\s*(--[a-zA-Z0-9-]+)/gi;
const HEX_FALLBACK = /var\(\s*(--[a-zA-Z0-9-]+)\s*,\s*#[0-9a-fA-F]{3,8}\s*\)/gi;

/** Token names actually DEFINED by the design system. */
function definedTokens() {
  // The theme file is read like the component CSS (#3278): a commented-out
  // or quoted `--x:` must not resolve a live var(--x) — retiring a token by
  // commenting it out would otherwise mask every phantom referencing it.
  const css = cssText(fs.readFileSync(THEME_VARS, 'utf8'));
  const names = new Set();
  // Matches `--name:` at any indentation, in every theme block (light, dark,
  // high-contrast) so a token defined only in a dark block still counts.
  for (const m of css.matchAll(CUSTOM_PROPERTY_DEF)) names.add(m[1]);
  return names;
}

const tokens = definedTokens();

// One walk and one read per component: several scans below share them.
const COMPONENT_ROOT = path.resolve(SRC, 'components');
const COMPONENT_FILES = sourceFiles(COMPONENT_ROOT);
const SOURCES = new Map();
function sourceOf(file) {
  if (!SOURCES.has(file)) SOURCES.set(file, fs.readFileSync(file, 'utf8'));
  return SOURCES.get(file);
}

// --- DS conformance (#2977) ------------------------------------------------
//
// Rules 1 and 2 of this component's CLAUDE.md (DS primitives, DS tokens) had
// no mechanical gate: the guard above only covers token drift. (Rules 3,
// `!important`, and 4, legacy CSS removal, have no mechanical check — they are
// review judgements.) Two bypass classes recur in history (one-surface DS
// passes ed990d5a9, c40c1644a, bc1989f8a, fd68e3ee9, 30ecbf9f0):
//
//   1. a native <button> outside components/ds/ instead of DsButton;
//   2. a bare px literal in gap/padding/margin inside a <style> block,
//      bypassing the --space-* scale (4/8/16/24/32/48).
//
// Scope: src/components/ (the tree the token guard walks; rule 1 skips
// components/ds/, the primitives themselves) and, for rule 2, the spacing
// properties only (gap/padding/margin) — colour, radius, shadow and
// typography literals are not gated.
//
// The baseline below is the existing debt (a ratchet): a violation already
// listed may not grow, a new one fails, and a stale entry fails too. Shrink
// it by migrating a surface; regenerate it deliberately with
// DS_BASELINE_UPDATE=1 when a change legitimately moves a count.
const DS_DIR = path.join('components', 'ds');
const CONFORMANCE_BASELINE = path.resolve(__dirname, 'designTokens.baseline.json');
// The unresolved-token inventory the resolution ratchet below carries (#3278).
const UNRESOLVED_BASELINE = path.resolve(__dirname, 'designTokens.unresolved-tokens.json');

/** The value with every var(...) reference removed (balanced parentheses). */
function withoutVar(value) {
  let out = '';
  for (let i = 0; i < value.length;) {
    // CSS function names are ASCII case-insensitive: VAR() is var(). Slice
    // before lowercasing: toLowerCase can change the string's length, so a
    // lowered copy would misalign the indices.
    if (value.slice(i, i + 4).toLowerCase() === 'var(') {
      let depth = 0;
      let j = i + 3;
      for (; j < value.length; j += 1) {
        if (value[j] === '(') depth += 1;
        else if (value[j] === ')' && (depth -= 1) === 0) {
          j += 1;
          break;
        }
      }
      i = j;
    } else {
      out += value[i];
      i += 1;
    }
  }
  return out;
}

/** Violation keys (with duplicates) for one component source. */
function scanComponent(rel, src) {
  const found = [];
  // Comments and script strings are not markup (nor styles): a template
  // comment, a raw-HTML print view or a CSS snippet built in script must not
  // count as a bypass.
  const markup = withoutScriptsAndComments(src);
  if (!rel.startsWith(DS_DIR + path.sep)) {
    // The open tags are read through cssSource's element scanner, so a
    // `<button` inside a quoted attribute value is text and not a tag
    // (#3254): the raw regex counted it as a native button. The scanner
    // anchors the name with `(?![\w.:-])`, not `\b`, which fires before a
    // hyphen and would count a hyphenated sibling tag (`<button-group>`) as
    // a native button (#3243).
    found.push(...elementsOf(templateOf(src), 'button').map(() => `${rel} :: native-button`));
  }
  // The spacing declarations are read through cssSource's shared parser
  // (#3279) — one CSS parser in the tree: a spacing-lookalike inside a
  // quoted string is not a declaration, and the logical longhands
  // (padding-block-start, margin-inline-end, …) are in the family. The key
  // carries (file, property) + a COUNT (#3277), mirroring the native-button
  // half: a NEW declaration raises the count, a removed one lowers it, and a
  // reformat or value rewording stops reddening the ratchet — at the price
  // that two different px values of one property in one file merge into one
  // count.
  for (const block of styleBlocks(markup, { stripped: true })) {
    for (const { prop, value } of spacingDeclarations(block)) {
      // A token reference is conformant even when it carries a px fallback;
      // any px literal left OUTSIDE a var() is the bypass.
      if (!/\d+px/i.test(withoutVar(value))) continue;
      found.push(`${rel} :: spacing-px :: ${prop}`);
    }
  }
  return found;
}

/** Violation key -> occurrence count across the component tree. */
function conformanceCounts() {
  const counts = new Map();
  for (const file of COMPONENT_FILES) {
    for (const key of scanComponent(path.relative(SRC, file), sourceOf(file))) {
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  return counts;
}

/** One parse per component, memoized: the markup without scripts and
 *  comments, every style block as live CSS (`cleanStyleBlocks`), the
 *  template, and the two projections the resolution checks read — the
 *  token DEFINITIONS and the var() REFERENCES. The file's "one walk and
 *  one read per component" design: the OKF scan, the resolution ratchet
 *  and the fallback gate each used to redo the identical pipeline. */
const PARSED = new Map();
function parsedOf(file) {
  if (!PARSED.has(file)) {
    const markup = withoutScriptsAndComments(sourceOf(file));
    const blockCss = cleanStyleBlocks(markup);
    const template = templateOf(markup);
    // Comment-blind like the references (#3278): a `--x:` inside an HTML
    // comment, a script string, a CSS comment or a quoted string must not
    // resolve a live var(--x) — a commented-out definition would otherwise
    // mask the phantom it was retired for. The template markup is scanned
    // as written, so a STATIC inline `style="--x: …"` attribute keeps its
    // definition — but a `:style` binding key (`'--x': v`) does not match
    // the scan (the quote intervenes): the tree's two binding-defined
    // tokens sit in the ratchet baseline because of exactly that, and the
    // miss joins the documented conservative class (so does a `--x:` in
    // display copy — a text node scans as written).
    const defs = new Set();
    for (const css of blockCss) {
      for (const m of css.matchAll(CUSTOM_PROPERTY_DEF)) defs.add(m[1]);
    }
    for (const m of template.matchAll(CUSTOM_PROPERTY_DEF)) defs.add(m[1]);
    PARSED.set(file, { refs: varReferencesOfMarkup(markup, blockCss), defs, blockCss });
  }
  return PARSED.get(file);
}

/** Token names defined ANYWHERE in the component tree (scoped overrides): a
 *  DS component consumes tokens its consumers declare, so a definition in a
 *  different file is by design. Computed lazily off the shared walk — a
 *  test selection that never resolves a token pays no walk. */
let SCOPED_DEFINITIONS_CACHE = null;
function scopedDefinitions() {
  if (!SCOPED_DEFINITIONS_CACHE) {
    SCOPED_DEFINITIONS_CACHE = new Set();
    for (const file of COMPONENT_FILES) {
      for (const name of parsedOf(file).defs) SCOPED_DEFINITIONS_CACHE.add(name);
    }
  }
  return SCOPED_DEFINITIONS_CACHE;
}

/** Every var() reference the component's CSS actually carries, read so a
 *  documentation comment naming or showing a token never counts (#3278):
 *  HTML comments and script blocks are dropped first, and inside the style
 *  blocks both the CSS comments and the quoted strings are removed before
 *  the references are read — `content: "var(--undef)"` is display text, the
 *  same lookalike class the spacing scan stops counting (#3279). The
 *  template's inline style attributes carry var() too and are read as
 *  written: a lookalike in a template attribute's display text or in a text
 *  node (display copy naming a token) is a documented conservative miss
 *  (reading it needs attribute-aware parsing); the corpus carries none
 *  (measured 2026-12-29). */
function varReferencesOfMarkup(markup, blockCss = cleanStyleBlocks(markup)) {
  const refs = [];
  for (const css of blockCss) {
    for (const m of css.matchAll(VAR_REFERENCE)) refs.push(m[1]);
  }
  for (const m of templateOf(markup).matchAll(VAR_REFERENCE)) refs.push(m[1]);
  return refs;
}

/** Synthetic sources (the self-check below) parse directly; component files
 *  read the shared walk (`parsedOf`). */
function varReferences(src) {
  // CSS function names are case-insensitive: VAR( resolves like var( —
  // the same rule withoutVar applies below.
  return varReferencesOfMarkup(withoutScriptsAndComments(src));
}

/** True when the token `name` resolves nowhere: not in the global vocabulary
 *  and not a scoped override in the tree. */
function unresolved(name) {
  return !tokens.has(name) && !scopedDefinitions().has(name);
}

/** The ratchet mechanics both count baselines share: regenerate under the
 *  env flag, then EXACT-match the counts — a count that grew is a new
 *  bypass, a stale entry keeps a paid-down offence authorized (regenerate
 *  in the same change that pays the debt down). */
function expectCountRatchet(counts, baselinePath, updateEnv) {
  if (process.env[updateEnv] === '1') {
    const sorted = Object.fromEntries([...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    fs.writeFileSync(baselinePath, JSON.stringify(sorted, null, 2) + '\n');
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const grown = [];
  for (const [key, count] of counts) {
    const known = baseline[key] || 0;
    if (count > known) grown.push(`${key} (${count}, baseline ${known})`);
  }
  expect(grown).toEqual([]);
  const stale = Object.keys(baseline)
    .filter((key) => (counts.get(key) || 0) !== baseline[key])
    .map((key) => `${key} (${counts.get(key) || 0}, baseline ${baseline[key]})`);
  expect(stale).toEqual([]);
}

describe('design tokens', () => {
  test('the theme defines a usable vocabulary', () => {
    // A guard that passes because the parser found nothing is worse than none.
    expect(tokens.size).toBeGreaterThan(50);
    expect(tokens.has('--bg')).toBe(true);
    expect(tokens.has('--fg')).toBe(true);
    expect(tokens.has('--border')).toBe(true);
    expect(tokens.has('--surface')).toBe(true);
  });

  test('no OKF component references a custom property that is defined nowhere', () => {
    // A `var(--x)` is valid if `--x` is defined GLOBALLY (theme-variables.css)
    // or as a SCOPED OVERRIDE anywhere in the component tree. The DS components
    // consume tokens their consumers declare — `--ds-btn-ghost-color` is set in
    // NavBarComponent, StudioDashboard and RepoEditorShell and read by
    // ds/Button.vue — so the definition is in a different file by design. A
    // purely global check produces false positives on that pattern; the defect
    // condition is a token with no definition in EITHER scope.
    //
    // Scoped to the OKF tree, which is !1069's blast radius. The tree-wide
    // counterpart of this scan is the resolution ratchet below, which
    // carries the unresolved inventory outside OKF as a ratchet baseline —
    // the per-token decisions are filed separately, and none of those
    // offenders render invisibly the way the frontmatter panel did. The
    // references are read through the same comment-blind reader the ratchet
    // uses, so a documentation comment showing a token reddens nothing.
    const files = COMPONENT_FILES.filter((f) => f.startsWith(path.join(COMPONENT_ROOT, 'okf') + path.sep));
    expect(files.length).toBeGreaterThan(5);

    const offenders = [];
    for (const file of files) {
      for (const name of parsedOf(file).refs) {
        if (unresolved(name)) {
          offenders.push(`${path.relative(SRC, file)} -> ${name}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('every var() reference resolves somewhere in the tree (!1069 phantom class)', () => {
    // RESOLUTION, not a name list (#3278): !1069's defect class is a var()
    // reference nothing defines — the declaration falls back to its initial
    // value and the styling vanishes, invisible in review. The former rule
    // grepped six frozen prefixes in the RAW source: a documentation comment
    // naming a token redded the gate (comment-blind), and a phantom outside
    // the list (`--color-info`) escaped (prefix-incomplete). Reading the
    // var() REFERENCES out of the real CSS and resolving each catches the
    // whole class, whatever the name.
    //
    // The tree-wide scan surfaces the unresolved references outside OKF
    // (22 tokens over 26 occurrences, measured 2026-12-29 at the
    // conversion) — a separate inventory decision, carried as a ratchet: a
    // NEW unresolved reference fails, and paying one down regenerates the
    // baseline in the same change.
    //
    // The ratchet counts OCCURRENCES per (file, token), like the DS
    // conformance ratchet below: a first reference raises 0 -> 1, a further
    // one raises the count — a unique-key Set would let a SECOND use of an
    // already-baselined token land unseen.
    const counts = new Map();
    for (const file of COMPONENT_FILES) {
      for (const name of parsedOf(file).refs) {
        if (unresolved(name)) {
          const key = `${path.relative(SRC, file)} -> ${name}`;
          counts.set(key, (counts.get(key) || 0) + 1);
        }
      }
    }
    expectCountRatchet(counts, UNRESOLVED_BASELINE, 'TOKEN_BASELINE_UPDATE');
  });

  test('the reference reader is comment-, script- and string-blind', () => {
    // The resolution ratchet above flags what varReferences() returns: a
    // lookalike in text the browser never parses as CSS must not become an
    // offender (a documentation comment redded the former !1069 grep,
    // #3278, and a quoted string is display text — the same class the
    // spacing reader stops counting, #3279).
    expect(varReferences('<template><p /></template>\n<style>.x { color: var(--real); }</style>')).toEqual(['--real']);
    expect(varReferences('<!-- var(--phantom) was here -->')).toEqual([]);
    expect(varReferences('<script>const s = "var(--phantom)";</script>')).toEqual([]);
    expect(varReferences('<style>/* var(--phantom) */</style>')).toEqual([]);
    expect(varReferences('<style>.x { content: "var(--phantom)"; color: var(--real); }</style>')).toEqual(['--real']);
    // an unquoted url() token is not a string: skipping it wholesale keeps a
    // quote-carrying URL from blanking the declarations after it
    expect(varReferences('<style>.x { background: url(a"b.png); color: var(--real); }</style>')).toEqual(['--real']);
    // a QUOTED url token IS a string: its content is URL text the browser
    // never substitutes, so a var() inside it is not a reference
    expect(varReferences('<style>.x { background: url("var(--phantom)"); color: var(--real); }</style>')).toEqual([
      '--real'
    ]);
    expect(varReferences("<style>.x { background: url( 'var(--phantom)' ); color: var(--real); }</style>")).toEqual([
      '--real'
    ]);
    // the reader only READS: a name nothing defines is returned, and the
    // ratchet decides resolution
    expect(varReferences('<style>.x { border: var(--phantom); }</style>')).toEqual(['--phantom']);
  });

  test('no style block carries a live hardcoded light-mode colour fallback', () => {
    // A `var(--token, #fff)` fallback never fires while the token is defined
    // — dead weight — but if the token is ever removed it silently restores
    // a hardcoded light-mode colour in dark mode. RESOLUTION decides live
    // versus dead weight (#3278): the offender is the fallback whose token
    // resolves NOWHERE. The former rule listed three files, so the same
    // shape elsewhere (7 measured) escaped it; a tree-wide scan over the
    // real style blocks covers the corpus. When a token dies, the
    // resolution ratchet above goes red on the reference and this one on
    // the fallback that fed it.
    //
    // Scoped to <style> blocks on purpose. ConceptEditor also sets an inline
    // style from script for the transient PII flash — that one is tokenized
    // too (round 18, #80491: var(--warning)/var(--warning-ink), replacing a
    // hardcoded #111 that was unreadable on the dark theme).
    const offenders = [];
    for (const file of COMPONENT_FILES) {
      for (const css of parsedOf(file).blockCss) {
        for (const m of css.matchAll(HEX_FALLBACK)) {
          if (unresolved(m[1])) offenders.push(`${path.relative(SRC, file)} -> ${m[0]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the DS-conformance scan detects both bypass classes', () => {
    // Self-check: the ratchet below passes on an empty scan too, so the
    // regexes are proven on synthetic sources, not on today's tree.
    const cases = [
      // A native button is the bypass; DS primitives are where buttons belong.
      ['<button class="x">', ['components/Widget.vue :: native-button']],
      // A hyphenated sibling tag is not a native button (#3243): `\b` would
      // fire before the hyphen.
      ['<button-group>', []],
      ['<button-group><button class="x">', ['components/Widget.vue :: native-button']],
      ['<style>.x { gap: 6px; }</style>', ['components/Widget.vue :: spacing-px :: gap']],
      // The key carries (file, property) + a count (#3277): two different px
      // values of one property merge into one key — the accepted trade for a
      // ratchet that a reformat or value rewording cannot redden.
      [
        '<style>.x { gap: 6px; gap: 8px; }</style>',
        ['components/Widget.vue :: spacing-px :: gap', 'components/Widget.vue :: spacing-px :: gap']
      ],
      // A spacing-lookalike inside a quoted string is not a declaration: the
      // local regex flagged it, the shared parser answers [] (#3279).
      ['<style>.x { content: "gap: 6px"; }</style>', []],
      // Nested CSS: the inner rule's declarations count once each — the
      // outer body never fragments them into ghosts (the C3 review measured
      // the double count on the middle segment of a 3-declaration nested
      // body, which is what this case pins).
      [
        '<style>.x { .y { margin: 2px; gap: 6px; padding: 4px } }</style>',
        [
          'components/Widget.vue :: spacing-px :: margin',
          'components/Widget.vue :: spacing-px :: gap',
          'components/Widget.vue :: spacing-px :: padding'
        ]
      ],
      // A token with a px fallback is conformant; a non-spacing px is not a hit.
      ['<style>.x { gap: var(--space-xs, 4px); }</style>', []],
      ['<style>.x { width: 6px; }</style>', []],
      // Not the bypass: a comment or a script-built HTML string.
      ['<!-- <button> -->', []],
      ['<script>const s = "<button>";</script>', []],
      // A `<button` inside a quoted attribute value is text, not a tag
      // (#3254): the raw regex counted it as a native button.
      ['<div title="<button>">x</div>', []],
      // A `<button` in the template TEXT is a tag for Vue's parser, so it
      // still counts.
      ['<p>literal <button> text</p>', ['components/Widget.vue :: native-button']],
      // A `</script>` inside a string does not end the block.
      [
        '<script>\nconst s = "</script><button>";\n</script>\n<button class="real">',
        ['components/Widget.vue :: native-button']
      ],
      // A one-line block does not swallow the template up to a later block.
      [
        '<script>const a = 1;</script>\n<button class="real">\n<script>\nx\n</script>\n',
        ['components/Widget.vue :: native-button']
      ],
      // Still the bypass: a logical longhand, no trailing semicolon, an
      // uppercase unit, a grid longhand, and a px literal beside a token.
      [
        '<style>.x { padding-block-start: 6px }</style>',
        ['components/Widget.vue :: spacing-px :: padding-block-start']
      ],
      ['<style>.x { gap: 4PX; }</style>', ['components/Widget.vue :: spacing-px :: gap']],
      ['<style>.x { grid-column-gap: 6px; }</style>', ['components/Widget.vue :: spacing-px :: grid-column-gap']],
      ['<style>.x { margin: var(--space-md) 6px; }</style>', ['components/Widget.vue :: spacing-px :: margin']],
      // A commented-out declaration and a case-insensitive VAR() are not bypasses.
      ['<style>/* gap: 6px; */</style>', []],
      ['<style>.x { gap: VAR(--space-xs, 4px); }</style>', []],
      // toLowerCase() can change a string's length (İ): a lowered copy indexed
      // with the original offsets would swallow the px after the var() and miss
      // this bypass entirely.
      ['<style>.x { gap: İ var(--space-xs) 4px; }</style>', ['components/Widget.vue :: spacing-px :: gap']]
    ];
    for (const [src, expected] of cases) {
      expect(scanComponent('components/Widget.vue', src)).toEqual(expected);
    }
    expect(scanComponent('components/ds/Button.vue', '<button>')).toEqual([]);
  });

  test('DS conformance: no new native <button> outside ds/ and no new bare px spacing', () => {
    // Rule 1 (DS primitives) and rule 2 (DS tokens) of the component
    // CLAUDE.md, ratcheted against the baseline. A count that grows is a
    // new bypass: use DsButton / a --space-* token, or regenerate the
    // baseline only when the increase is deliberate.
    expectCountRatchet(conformanceCounts(), CONFORMANCE_BASELINE, 'DS_BASELINE_UPDATE');
  });
});
