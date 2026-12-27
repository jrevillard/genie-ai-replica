// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
/**
 * The mobile DS component census the docs publish must equal the tree.
 *
 * Two documents carry the hand-maintained census of
 * `mobile/genie_ai_mobile/lib/design_system/components/`:
 *   - `mobile/genie_ai_mobile/CLAUDE.md` — the design-system architecture
 *     sketch, whose `components/` subtree names every primitive file;
 *   - `site/content/en/docs/mobile/ui-component-inventory-mobile.md` — the
 *     Snapshot table's Design-system-primitives row and the Design system
 *     section's Primitives table.
 *
 * The census drifted before (#3235: the sketch sat stale at 4 of 6
 * primitives until that fix regenerated it by hand), so the next primitive
 * added would stale both documents again, silently. This gate IS the
 * verifier: it recounts the tracked `.dart` files of the real directory
 * and diffs every claim above against the recount.
 *
 * What it deliberately does NOT verify: the doc's other Snapshot rows (the
 * Dart-file total, UI components, tokens, services, locales) and the
 * sketch's `tokens/`/`theme/` subtrees. Their membership is the doc's own
 * classification, and re-deriving it here would be a second copy of the
 * classification, able to drift from the doc exactly like the census did
 * — the boundary the frontend gate (#3231) drew, held here too.
 *
 * A claim whose marker line is missing is a failure, not a skip: a
 * reworded Snapshot row must fail loudly here, never retire the claim by
 * escaping the regex.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { dartFiles, mobileClaudeMdClaims, mobileDocClaims } = require('../validators/mobile-ds-inventory');

const REPO = path.join(__dirname, '..', '..', '..');
const DS_DIR = 'mobile/genie_ai_mobile/lib/design_system/components';
const SITE_DOC = path.join(REPO, 'site/content/en/docs/mobile/ui-component-inventory-mobile.md');
const CLAUDE_MD = path.join(REPO, 'mobile/genie_ai_mobile/CLAUDE.md');

const read = (file) => fs.readFileSync(file, 'utf8');

/** Drop every line carrying `needle` — the fixture mutations that empty a
 * listing without leaving a row behind. */
const dropLines = (text, needle) =>
  text
    .split('\n')
    .filter((line) => !line.includes(needle))
    .join('\n');

describe('mobile-ds-inventory extractors (fixtures)', () => {
  const claudeFixture = [
    '## Design System',
    '',
    '### Architecture',
    '',
    '```',
    'lib/design_system/',
    '├── tokens/',
    '│   ├── app_tokens.dart          # Type-safe color tokens',
    '│   └── radii.dart               # DsRadii',
    '├── theme/',
    '│   └── app_theme.dart           # ThemeData builder',
    '└── components/',
    '    ├── ds_button.dart           # DsButton — variants: primary, secondary',
    '    ├── ds_card.dart             # DsCard',
    '    └── ds_spinner.dart          # DsSpinner',
    '```',
    '',
    '### Rules',
    '',
    '1. Always use DS components.'
  ].join('\n');

  it('extracts the sketch census of the mobile CLAUDE.md', () => {
    // The exact equality also proves the fixture's tokens/ and theme/
    // entries are NOT the census: only the components/ subtree is.
    const claims = mobileClaudeMdClaims(claudeFixture, 'genie_ai_mobile/CLAUDE.md');
    expect(claims.sketchListed).toEqual(['ds_button.dart', 'ds_card.dart', 'ds_spinner.dart']);
  });

  it('the harvest accepts a primitive that drops the ds_ prefix', () => {
    // `ds_` is the naming convention, not the census contract: a renamed
    // primitive must stay listable, or a CORRECT regeneration would leave
    // the gate permanently red with the fix action unnameable.
    const renamed = claudeFixture.replace('ds_spinner.dart', 'spinner.dart');
    const claims = mobileClaudeMdClaims(renamed, 'genie_ai_mobile/CLAUDE.md');
    expect(claims.sketchListed).toContain('spinner.dart');
  });

  it('the sketch anchor survives an earlier prose cross-reference', () => {
    // A prose mention of lib/design_system/ ABOVE the Architecture section
    // must not move the fence window: the heading section is the anchor,
    // the marker is looked up only inside it.
    const withProse = 'The DS tree lives under `lib/design_system/`.\n\n' + claudeFixture;
    const claims = mobileClaudeMdClaims(withProse, 'genie_ai_mobile/CLAUDE.md');
    expect(claims.sketchListed).toEqual(['ds_button.dart', 'ds_card.dart', 'ds_spinner.dart']);
  });

  it('fails loudly when a CLAUDE.md claim line is reworded away', () => {
    const noSketch = claudeFixture.replace('lib/design_system/', 'the design system:');
    expect(() => mobileClaudeMdClaims(noSketch, 'genie_ai_mobile/CLAUDE.md')).toThrow(/design-system sketch line/);
    const noSubtree = claudeFixture.replace('└── components/', '└── primitives/');
    expect(() => mobileClaudeMdClaims(noSubtree, 'genie_ai_mobile/CLAUDE.md')).toThrow(/"components\/" subtree line/);
    const emptied = dropLines(claudeFixture, 'ds_');
    expect(() => mobileClaudeMdClaims(emptied, 'genie_ai_mobile/CLAUDE.md')).toThrow(
      /no listed primitives under the sketch/
    );
    const noClose = claudeFixture.replace(
      '    └── ds_spinner.dart          # DsSpinner\n```',
      '    └── ds_spinner.dart          # DsSpinner'
    );
    expect(() => mobileClaudeMdClaims(noClose, 'genie_ai_mobile/CLAUDE.md')).toThrow(/closed fenced block/);
  });

  const docFixture = [
    '## Snapshot',
    '',
    '| Bucket | Count | Where |',
    '|--------|------:|-------|',
    '| Dart files (whole `lib/`) | **9** | `mobile/genie_ai_mobile/lib/**/*.dart` |',
    '| Design system primitives (`lib/design_system/components/`) | **3** | `ds_button, ds_card, ds_spinner` |',
    '| Design tokens (`lib/design_system/tokens/`) | **2** | `app_tokens, radii` |',
    '',
    '## Design system',
    '',
    '### Primitives (`lib/design_system/components/`)',
    '',
    '| Component | Description |',
    '|-----------|-------------|',
    '| `ds_button.dart` | Button with variants |',
    '| `ds_card.dart` | Container |',
    '| `ds_spinner.dart` | Progress indicator |',
    '',
    '### Tokens (`lib/design_system/tokens/`)',
    '',
    '| Token | Description |',
    '|-------|-------------|',
    '| `app_tokens.dart` | Global tokens |',
    '| `radii.dart` | Radius tokens |'
  ].join('\n');

  it('extracts every count claim of the site doc', () => {
    const claims = mobileDocClaims(docFixture, 'ui-component-inventory-mobile.md');
    expect(claims.snapshotCount).toBe(3);
    expect(claims.snapshotNames).toEqual(['ds_button', 'ds_card', 'ds_spinner']);
    expect(claims.primitivesFiles).toEqual(['ds_button.dart', 'ds_card.dart', 'ds_spinner.dart']);
  });

  it('fails loudly when a site-doc claim line is reworded away', () => {
    const reworded = docFixture.replace('Design system primitives (`lib/design_system/components/`)', 'DS primitives');
    expect(() => mobileDocClaims(reworded, 'ui-component-inventory-mobile.md')).toThrow(
      /Snapshot Design system primitives row/
    );
    // The needle empties the Primitives table (and the Tokens table below
    // it, harmlessly) WITHOUT touching the Snapshot row — the snapshot
    // row's Where cell also contains "| `ds_", so a needle that hits it
    // would fail the snapshot claim instead of the one under test.
    const emptied = dropLines(docFixture, '.dart` |');
    expect(() => mobileDocClaims(emptied, 'ui-component-inventory-mobile.md')).toThrow(/no Primitives table rows/);
  });

  it('the Primitives heading is matched line-anchored', () => {
    // A deeper heading carrying the marker as a prefix (`#### Primitives`)
    // must not slice the section: the marker must OPEN a heading line.
    const h4 = docFixture.replace('### Primitives', '#### Primitives');
    expect(() => mobileDocClaims(h4, 'ui-component-inventory-mobile.md')).toThrow(/no section matching ### Primitives/);
    // Nor a longer heading that merely carries the marker as a prefix.
    const longer = docFixture.replace('### Primitives', '### PrimitivesTable');
    expect(() => mobileDocClaims(longer, 'ui-component-inventory-mobile.md')).toThrow(
      /no section matching ### Primitives/
    );
  });

  it('the Primitives table accepts a primitive that drops the ds_ prefix', () => {
    const renamed = docFixture.replace('| `ds_spinner.dart` |', '| `spinner.dart` |');
    const claims = mobileDocClaims(renamed, 'ui-component-inventory-mobile.md');
    expect(claims.primitivesFiles).toContain('spinner.dart');
  });
});

describe('mobile-ds-inventory gate (the real tree)', () => {
  // No basename mapping: dartFiles returns paths relative to the (flat)
  // directory, and a nested file must surface as `sub/x.dart` — a loud
  // mismatch — never be silently stripped to a bare name that could pass.
  const actual = dartFiles(DS_DIR).sort();
  const claude = mobileClaudeMdClaims(read(CLAUDE_MD), 'genie_ai_mobile/CLAUDE.md');
  const doc = mobileDocClaims(read(SITE_DOC), 'ui-component-inventory-mobile.md');

  it('recounts a non-empty tree (an empty recount means the walk, not the docs, broke)', () => {
    expect(actual.length).toBeGreaterThan(0);
  });

  it('the CLAUDE.md sketch equals the recount', () => {
    expect([...claude.sketchListed].sort()).toEqual(actual);
  });

  it('the site doc Snapshot row equals the recount', () => {
    expect(doc.snapshotCount).toBe(actual.length);
    expect([...doc.snapshotNames].sort()).toEqual(actual.map((file) => file.replace(/\.dart$/, '')));
  });

  it('the site doc Primitives table equals the recount', () => {
    expect([...doc.primitivesFiles].sort()).toEqual(actual);
  });
});
