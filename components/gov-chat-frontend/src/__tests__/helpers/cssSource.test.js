'use strict';

// The shared CSS source-text reader (#3195). The chip-containment and
// dashboard-card-wrap gates assert on its verdicts; a parser regression
// would weaken every gate at once, so the edge cases they rely on are
// pinned here.

const {
  styleBlocks,
  styleBlock,
  templateOf,
  withoutScriptsAndComments,
  rule,
  allRules,
  selectorIdentity,
  selectorTargets,
  declarations,
  declares,
  elementsOf,
  elementsWithClass,
  scanElements,
  attributesOf,
  tagNameOf
} = require('./cssSource');

describe('styleBlocks / styleBlock / templateOf', () => {
  const source = [
    '<template><p class="x">hello</p></template>',
    '<style scoped>',
    '/* a comment with a } brace */',
    '.a { color: red; }',
    '.b { color: blue; }',
    '</style>',
    '<style>',
    '.c { color: green; }',
    '</style>'
  ].join('\n');

  test('styleBlocks returns every style block in document order', () => {
    expect(styleBlocks(source)).toEqual([
      '\n/* a comment with a } brace */\n.a { color: red; }\n.b { color: blue; }\n',
      '\n.c { color: green; }\n'
    ]);
  });

  test('styleBlock strips comments (even one holding a brace) and joins every block', () => {
    const style = styleBlock(source);
    expect(style).not.toContain('a comment');
    expect(style).toContain('.a { color: red; }');
    expect(style).toContain('.c { color: green; }');
  });

  test('templateOf returns the top-level template element only', () => {
    expect(templateOf(source)).toBe('<template><p class="x">hello</p></template>');
  });

  test('templateOf excludes the script, so script strings cannot satisfy a template gate', () => {
    const withScript = '<template><p /></template>\n<script>\nconst s = ":title=\\"row.error\\"";\n</script>\n';
    expect(templateOf(withScript)).toBe('<template><p /></template>');
  });

  test('templateOf ignores a </template> string inside the script block', () => {
    const withScript = '<template><p /></template>\n<script>\nconst s = "</template>";\n</script>\n';
    expect(templateOf(withScript)).toBe('<template><p /></template>');
  });

  test('templateOf keeps the root template open past a nested template close (#3225)', () => {
    // a nested <template> closes before the root one: an element written after
    // the nested close is still the root template's markup, and the element
    // scan descends INTO the nested template to find markup inside it (the
    // contract the removed DsPill consumer case duplicated)
    const withNested =
      '<template><div><template v-if="a"><p>nested</p></template><p class="after">after</p></div></template>';
    const template = templateOf(withNested);
    expect(template).toBe(withNested);
    expect(elementsOf(template, 'p').map((el) => el.html)).toEqual(['<p>nested</p>', '<p class="after">after</p>']);
  });

  test('styleBlocks ignores a <style> string inside the script block', () => {
    const withScript =
      '<template><p /></template>\n<script>\nconst s = `<style>@keyframes spin { to { transform: rotate(360deg); } }</style>`;\n</script>\n<style scoped>\n.a { color: red; }\n</style>';
    expect(styleBlocks(withScript)).toEqual(['\n.a { color: red; }\n']);
  });

  test('script stripping does not end at a </script> inside a JS string', () => {
    const withScript = [
      '<template><p /></template>',
      '<script>',
      'const s = "</script><style>.fake { color: red; }</style>";',
      '</script>',
      '<style scoped>',
      '.real { color: blue; }',
      '</style>'
    ].join('\n');
    expect(styleBlocks(withScript)).toEqual(['\n.real { color: blue; }\n']);
    expect(templateOf(withScript)).toBe('<template><p /></template>');
  });

  test('styleBlock keeps a token boundary where a comment separated two tokens', () => {
    const style = styleBlock('<style>.a { margin: 1px/*x*/2px; }</style>');
    expect(style).toContain('margin: 1px 2px;');
    expect(declarations(rule(style, '.a'), 'margin')).toEqual(['1px 2px']);
  });

  test('styleBlocks honours {stripped:true} — the caller’s own strip is trusted, not redone', () => {
    // The fixture carries a script so the option DISCRIMINATES (#3280): on a
    // script-free source the flag is undetectable, which is why the former
    // fixture pinned nothing. The round-trip is the contract a consumer
    // relies on: passing the flag AFTER its own strip answers what the
    // default answers on the raw source.
    const raw =
      '<template><p /></template>\n<script>const s = "<style>.fake { color: red; }</style>";</script>\n<style>.a { color: red; }</style>';
    expect(styleBlocks(raw)).toEqual(['.a { color: red; }']);
    // stripped:true scans the text as-is: the script's fake block is seen —
    // the flag must not silently re-strip, or the option is dead weight
    expect(styleBlocks(raw, { stripped: true })).toEqual(['.fake { color: red; }', '.a { color: red; }']);
    expect(styleBlocks(withoutScriptsAndComments(raw), { stripped: true })).toEqual(styleBlocks(raw));
  });

  test('templateOf returns the whole source when there is no template or style block', () => {
    expect(templateOf('.a { color: red; }')).toBe('.a { color: red; }');
  });

  test('styleBlock keeps comment-like text inside quoted strings', () => {
    const style = styleBlock(`<style>.a { content: "/* not a comment */"; color: red; }</style>`);
    expect(style).toContain('"/* not a comment */"');
    expect(style).toContain('color: red;');
  });
});

describe('rule / allRules', () => {
  const style = styleBlock(`
    <style>
      .a, .b { display: flex; flex-wrap: wrap; }
      .a--modifier { display: block; }
      .a:has(.b) { color: red; }
      @media (max-width: 600px) {
        .nested { color: blue; }
      }
    </style>
  `);

  test('rule matches a grouped selector list by membership', () => {
    expect(rule(style, '.b')).toBe(' display: flex; flex-wrap: wrap; ');
  });

  test('rule answers a base selector through its pseudo-class suffix', () => {
    expect(rule(style, '.a')).toBe(' display: flex; flex-wrap: wrap; ');
  });

  test('rule answers a modifier class with its own body, not its base’s', () => {
    expect(rule(style, '.a--modifier')).toBe(' display: block; ');
  });

  test('allRules returns leaf rules only — at-rule frames are containers', () => {
    expect(allRules(style).map((r) => r.selector)).toEqual(['.a, .b', '.a--modifier', '.a:has(.b)', '.nested']);
  });

  test('rule finds a selector that is the FIRST rule inside an at-rule', () => {
    const media = styleBlock(
      '<style>@media (max-width: 600px) { .first { color: red; } .second { color: blue; } }</style>'
    );
    expect(rule(media, '.first')).toBe(' color: red; ');
    expect(rule(media, '.second')).toBe(' color: blue; ');
  });

  test('rule prefers an exact selector over a pseudo-state rule with the same identity', () => {
    const style2 = styleBlock('<style>.foo:hover { max-width: 100%; } .foo { max-width: none; }</style>');
    expect(rule(style2, '.foo')).toBe(' max-width: none; ');
    expect(rule(style2, '.foo:hover')).toBe(' max-width: 100%; ');
  });

  test('rule prefers a top-level rule over a responsive at-rule override', () => {
    const style2 = styleBlock(
      '<style>.row { display: flex; flex-wrap: wrap; } @media (max-width: 600px) { .row { display: block; flex-wrap: nowrap; } }</style>'
    );
    expect(rule(style2, '.row')).toBe(' display: flex; flex-wrap: wrap; ');
  });

  test('rule resolves duplicate top-level rules last-wins (CSS cascade)', () => {
    const style2 = styleBlock('<style>.row { flex-wrap: wrap; } .row { flex-wrap: nowrap; }</style>');
    expect(rule(style2, '.row')).toBe(' flex-wrap: nowrap; ');
  });

  test('rule never answers from a prefixed selector', () => {
    // `.parent .row` styles `.row` inside `.parent` only; a gate that reads
    // it as "the rule that describes .row" stays green over a row that lost
    // its own rule.
    expect(rule('.parent .row { display: flex; flex-wrap: wrap; }', '.row')).toBeNull();
    expect(rule('.row:has(.chip) { flex-wrap: wrap; }', '.row')).toBe(' flex-wrap: wrap; ');
    expect(rule('.row:hover { flex-wrap: wrap; }', '.row')).toBe(' flex-wrap: wrap; ');
    // a pseudo-class argument may carry spaces: the selector is still one compound
    expect(rule('.row:nth-child(2n + 1) { flex-wrap: wrap; }', '.row')).toBe(' flex-wrap: wrap; ');
    // and a selector the stylesheet lacks ENTIRELY — no textual trace —
    // answers null: every consumer gate reads null as "not styled here"
    expect(rule('.row { display: flex; }', '.does-not-exist')).toBeNull();
  });

  test('a pseudo-element never answers for its base selector', () => {
    expect(selectorIdentity('.a::before')).toBe('.a::before');
    expect(selectorIdentity('.a:hover::before')).toBe('.a:hover::before');
    const style2 = styleBlock('<style>.a::before { content: ""; max-width: 100%; }</style>');
    expect(rule(style2, '.a')).toBeNull();
    expect(rule(style2, '.a::before')).toBe(' content: ""; max-width: 100%; ');
  });

  test('selectorIdentity reads the subject compound and keeps a bare pseudo-class non-empty', () => {
    expect(selectorIdentity('.a:hover .b')).toBe('.b');
    expect(selectorIdentity('.a:hover::before')).toBe('.a:hover::before');
    expect(selectorIdentity(':root')).toBe(':root');
    const style2 = styleBlock('<style>.a:hover .b { max-width: none; }</style>');
    expect(rule(style2, '.a')).toBeNull();
  });

  test('selectorTargets matches the subject compound only, not :has() arguments', () => {
    expect(selectorTargets('.row--meta:has(.chip)', '.chip')).toBe(false);
    expect(selectorTargets('.row--meta:has(.chip)', '.row--meta')).toBe(true);
    expect(selectorTargets('.row .chip', '.chip')).toBe(true);
    expect(selectorTargets('.chip--modifier', '.chip')).toBe(false);
    expect(selectorTargets('.chip, .other', '.other')).toBe(true);
  });

  test('a colon inside an attribute selector is not a pseudo-class', () => {
    expect(selectorIdentity('.ds-pill[data-x=a:hover]')).toBe('.ds-pill[data-x=a:hover]');
    expect(selectorIdentity('.ds-pill[data-x=a::b]')).toBe('.ds-pill[data-x=a::b]');
    expect(selectorIdentity('.ds-pill[data-x=a:hover]:hover')).toBe('.ds-pill[data-x=a:hover]');
    expect(selectorTargets('.ds-pill[data-x=a::b]', '.ds-pill')).toBe(true);
    expect(selectorTargets('.ds-pill[data-x=a:hover]', '.ds-pill')).toBe(true);
    // an attribute value that carries a colon is part of the compound
    expect(selectorTargets('.ds-pill[data-time=12:30]', '[data-time=12:30]')).toBe(true);
  });

  test('a class name inside an attribute value is not a selector (#3266)', () => {
    // `[data-label=".ds-pill"]` selects only the elements carrying that
    // attribute — it never reaches a `.ds-pill` element. The reader matched
    // the compound as TEXT, so the class name inside the value answered for
    // a rule that does not style the element.
    expect(selectorTargets('[data-label=".ds-pill"]', '.ds-pill')).toBe(false);
    // a compound that merely carries the attribute is still reached by the
    // class it names
    expect(selectorTargets('.ds-pill[data-label=".ds-pill"]', '.ds-pill')).toBe(true);
    // and an attribute selector still names the compound that carries it
    expect(selectorTargets('[data-state="open"]', '[data-state="open"]')).toBe(true);
    expect(selectorTargets('.row [data-state="open"]', '[data-state="open"]')).toBe(true);
    // a `\` escapes the next character inside the value, so the CSS string
    // `"a\".ds-pill"` ends at its LAST quote and `.ds-pill` stays inside it
    expect(selectorTargets('[title="a\\".ds-pill"]', '.ds-pill')).toBe(false);
    // a rule for one value does not answer for another: the reader asks
    // WHERE a match lands, so two values never collide
    expect(selectorTargets('[data-x="a"]', '[data-x="b"]')).toBe(false);
    expect(selectorTargets('[data-x=a]', '[data-x=b]')).toBe(false);
    expect(selectorTargets('[data-state="open"]', '[data-state="closed"]')).toBe(false);
    // a compound that names the class TWICE — once in a value, once in the
    // open — is named by the open one
    expect(selectorTargets('[data-label=".ds-pill"].ds-pill', '.ds-pill')).toBe(true);
    // and a global RegExp carries no state from one selector to the next
    expect(selectorTargets('[data-label=".ds-pill--info"], .ds-pill--info', /\.ds-pill--[\w-]+/g)).toBe(true);
    // a ZERO-WIDTH target: `(?<=")` matches inside the value (after the
    // opening quote) and outside it (after the closing one), so the scan
    // must advance past the refused empty match — V8's exec does not move
    // lastIndex on an empty match, and a scan that retries the same
    // position hangs instead of answering
    expect(selectorTargets('[data-x="a"]', /(?<=")/)).toBe(true);
  });

  test('selectorTargets never matches a pseudo-element rule, and always matches a subject that is only pseudo-classes', () => {
    expect(selectorTargets('.ds-pill::before', '.ds-pill')).toBe(false);
    expect(selectorTargets('.ds-pill:hover', '.ds-pill')).toBe(true);
    // a subject that is only pseudo-classes may be any element: it reaches every target
    expect(selectorTargets('.row > :last-child', '.ds-pill')).toBe(true);
    expect(selectorTargets('.row :is(.other, .chip)', '.ds-pill')).toBe(true);
  });

  test('a `*` target is textual, not the universal selector', () => {
    // the match is textual: a `*` target finds a compound that carries a `*`
    // no word character or hyphen follows — it does not reach every element
    expect(selectorTargets('.ds-pill', '*')).toBe(false);
    expect(selectorTargets('ab*', '*')).toBe(true);
    expect(selectorTargets('a*b', '*')).toBe(false);
  });

  test('a scoped escape is read as what its compiler keeps: it names no element of its own', () => {
    // compiled by @vue/compiler-sfc 3.5.44 with `scoped`: `.row :deep(.chip)`
    // becomes `.row[data-v-…] .chip`
    expect(selectorTargets('.row :deep(.chip)', '.chip')).toBe(true);
    expect(selectorTargets(':deep(.chip)', '.chip')).toBe(true);
    expect(selectorTargets('.row:deep(.chip)', '.chip')).toBe(true);
    expect(selectorTargets('.row :deep(.chip):hover', '.chip')).toBe(true);
    // the legacy alias and the other escapes compile to the same subject
    expect(selectorTargets('.row ::v-deep(.chip)', '.chip')).toBe(true);
    expect(selectorTargets('.row :slotted(.chip)', '.chip')).toBe(true);
    // the deprecated combinators need no handling of their own: the last
    // compound is the subject, as for any descendant
    expect(selectorTargets('.row >>> .chip', '.chip')).toBe(true);
    expect(selectorTargets('.row /deep/ .chip', '.chip')).toBe(true);
    // `.row :global(.chip)` and `:global(.chip) .other` both compile to
    // `.chip`: what follows `:global()` is dropped, what follows the other
    // escapes is kept
    expect(selectorTargets('.row :global(.chip)', '.chip')).toBe(true);
    expect(selectorTargets('.row ::v-global(.chip)', '.chip')).toBe(true);
    expect(selectorTargets(':global(.chip) .other', '.chip')).toBe(true);
    expect(selectorTargets(':global(.chip) .other', '.other')).toBe(false);
    expect(selectorTargets(':deep(.chip) .other', '.other')).toBe(true);
    // an argument list is read whole, every selector of it: the compiler
    // keeps only the first, and reading more is the safe side for a gate
    expect(selectorTargets('.row :deep(.chip, .pill)', '.pill')).toBe(true);
    // an argument may hold one level of parentheses: `:deep(.chip:nth-child(2))`
    // compiles to `[data-v-…] .chip:nth-child(2)`, and `:global(.chip:not(.q))`
    // still compiles to its argument alone
    expect(selectorTargets('.row :deep(.chip:nth-child(2))', '.chip')).toBe(true);
    expect(selectorTargets('.row :slotted(.chip:nth-last-child(2n+1))', '.chip')).toBe(true);
    expect(selectorTargets(':global(.chip:not(.q)) .other', '.chip')).toBe(true);
    expect(selectorTargets(':global(.chip:not(.q)) .other', '.other')).toBe(false);
    // what precedes the escape is still a prefix, and a pseudo-element is still excluded
    expect(selectorTargets('.row :deep(.chip)', '.row')).toBe(false);
    expect(selectorTargets('.row :deep(.chip::before)', '.chip')).toBe(false);
    // the spelling inside a quoted value is a value, not a scope escape
    expect(selectorTargets('[title=":global(.chip)"] .other', '.other')).toBe(true);
  });

  test('selectorTargets takes a RegExp for a family of spellings', () => {
    const variants = /\.ds-pill--[\w-]+/;
    expect(selectorTargets('.card .ds-pill--info', variants)).toBe(true);
    expect(selectorTargets('.ds-pill--a-variant-added-later:hover', variants)).toBe(true);
    expect(selectorTargets('.ds-pill', variants)).toBe(false);
    expect(selectorTargets('.ds-pill-contain', variants)).toBe(false);
    // a rule on a pseudo-element never counts, whatever the target
    expect(selectorTargets('.ds-pill--info::before', variants)).toBe(false);
    // a global RegExp carries no state from one call to the next
    const globalVariants = /\.ds-pill--[\w-]+/g;
    expect(selectorTargets('.card .ds-pill--info', globalVariants)).toBe(true);
    expect(selectorTargets('.card .ds-pill--info', globalVariants)).toBe(true);
  });

  test('selectorTargets throws on a target that is not a simple selector (#3252)', () => {
    // An empty target matched every compound that starts with a
    // non-word character (`.`, `:`…), so `selectorTargets('.ds-pill', '')`
    // answered TRUE and a gate driven by a missing constant went green over
    // a component it never checked.
    for (const bad of [
      '',
      '   ',
      '.ds pill',
      '.a,.b',
      '.a>.b',
      ',.a',
      '.a,',
      '.a\r.b',
      '.a\f.b',
      '.a\t.b',
      '.a\n.b',
      undefined,
      null
    ]) {
      expect(() => selectorTargets('.ds-pill', bad)).toThrow(TypeError);
    }
    // a well-formed target the stylesheet lacks is not an error
    expect(selectorTargets('.ds-pill', '.ds-gone')).toBe(false);
    // a simple selector may carry a quoted space or a functional
    // pseudo-class — those are still ONE selector
    expect(() => selectorTargets('.ds-pill', '[title="a b"]')).not.toThrow();
    expect(() => selectorTargets('.ds-pill', ':not(.a .b)')).not.toThrow();
    expect(() => selectorTargets('.ds-pill', 'div.ds-pill')).not.toThrow();
    // a comma inside a quoted value is a value, not a selector list —
    // in either quote style, and with an escaped quote inside
    expect(() => selectorTargets('.ds-pill', '[title="a,b"]')).not.toThrow();
    expect(() => selectorTargets('.ds-pill', "[title='a,b']")).not.toThrow();
    expect(() => selectorTargets('.ds-pill', '[title="a\\",b"]')).not.toThrow();
    // a comma inside a functional pseudo-class is its argument, not a list
    expect(() => selectorTargets('.ds-pill', ':not(.a,.b)')).not.toThrow();
    // an empty list member names nothing: it must not answer for a target
    expect(selectorTargets('.a,,.b', '.ds-pill')).toBe(false);
    // the target's own whitespace is not part of it
    expect(() => selectorTargets('.ds-pill', ' .ds-pill ')).not.toThrow();
  });

  test('a string target must be the START of the subject compound (#3252)', () => {
    // A target that names no class (`pill` for the rule `.ds-pill`) matched
    // the tail of the compound and answered TRUE.
    expect(selectorTargets('.ds-pill', 'pill')).toBe(false);
    expect(selectorTargets('.ds-pill', '.ds-pill')).toBe(true);
    // the right boundary stays loose: a compound `.a.b` does reach a `.a`
    expect(selectorTargets('.a.b', '.a')).toBe(true);
  });

  test("a target's own pseudo-classes are stripped, like the subject's", () => {
    // the subject compound is read with its pseudo-classes stripped, so the
    // target's must be too: the rule `.ds-pill:hover` targets the `.ds-pill`
    // element, and the target `.ds-pill:hover` must answer for it
    expect(selectorTargets('.ds-pill:hover', '.ds-pill:hover')).toBe(true);
    expect(selectorTargets('.ds-pill:hover', '.ds-pill')).toBe(true);
    // a target that is nothing but a pseudo-class names no element
    expect(selectorTargets('.ds-pill', ':hover')).toBe(false);
    // and a target that names a PSEUDO-ELEMENT names no element either —
    // the rule side skips a pseudo-element rule the same way
    expect(selectorTargets('.ds-pill', '.ds-pill::before')).toBe(false);
    // but a `::` inside an attribute value is a value, not a pseudo-element
    expect(selectorTargets('[data-x=a::b]', '[data-x=a::b]')).toBe(true);
  });

  test('selector lists split on top-level commas only (:is/:not/:has keep their commas)', () => {
    const style2 = styleBlock('<style>.a:is(.x, .y) { color: red; } .b, .c:not(.d, .e) { color: blue; }</style>');
    expect(rule(style2, '.a')).toBe(' color: red; ');
    expect(rule(style2, '.b')).toBe(' color: blue; ');
    expect(rule(style2, '.c')).toBe(' color: blue; ');
    expect(rule(style2, '.y')).toBeNull();
  });

  test('braces inside quoted values do not open or close a rule', () => {
    const style2 = styleBlock('<style>.a { content: "{"; max-width: 100%; } .b { max-width: none; }</style>');
    expect(rule(style2, '.a')).toBe(' content: "{"; max-width: 100%; ');
    expect(rule(style2, '.b')).toBe(' max-width: none; ');
  });

  test('braces and comment-like text inside an unquoted url() are not CSS structure', () => {
    const style2 = styleBlock(
      '<style>.a { background: url(data:image/svg+xml,<svg>{/*x*/}</svg>); max-width: 100%; } .b { max-width: none; }</style>'
    );
    expect(style2).toContain('url(data:image/svg+xml,<svg>{/*x*/}</svg>)');
    expect(declarations(rule(style2, '.a'), 'max-width')).toEqual(['100%']);
    expect(allRules(style2).map((r) => r.selector)).toEqual(['.a', '.b']);
  });

  test('escaped parens and quotes inside an unquoted url() do not end it early', () => {
    const style2 = styleBlock(
      '<style>.a { background: url(foo\\){\\"bar); max-width: 100%; } .b { max-width: none; }</style>'
    );
    expect(declarations(rule(style2, '.a'), 'max-width')).toEqual(['100%']);
    expect(allRules(style2).map((r) => r.selector)).toEqual(['.a', '.b']);
  });
});

describe('elementsOf', () => {
  test('scans open tags quote-aware and accepts multiline closing tags', () => {
    const template = [
      '<DsPill :title="a > b" class="chip">',
      '  <span>text</span>',
      '</DsPill',
      '>',
      '<DsPill class="self-closing" />',
      '<DsPill class="second">two</DsPill>'
    ].join('\n');
    const pills = elementsOf(template, 'DsPill');
    expect(pills).toHaveLength(3);
    expect(pills[0].tag).toBe('<DsPill :title="a > b" class="chip">');
    // the WHOLE span, so the close tag's own whitespace tolerance (`</DsPill\n>`)
    // is pinned: a scanner that stopped matching it would span past the parent
    expect(pills[0].html).toBe('<DsPill :title="a > b" class="chip">\n  <span>text</span>\n</DsPill\n>');
    expect(pills[1].tag).toBe('<DsPill class="self-closing" />');
    expect(pills[2].html).toBe('<DsPill class="second">two</DsPill>');
  });

  test('ignores commented-out pills and DsPill text inside an attribute value', () => {
    const template = [
      '<!-- note > <DsPill>old</DsPill> -->',
      '<div data-template="<DsPill>"></div>',
      '<DsPill class="real">new</DsPill>'
    ].join('\n');
    const pills = elementsOf(template, 'DsPill');
    expect(pills).toHaveLength(1);
    expect(pills[0].tag).toBe('<DsPill class="real">');
  });

  test('skips a `<` that does not open a tag instead of scanning to the next `>`', () => {
    // `3 < 4` sits in the same parent as the pill: scanning from that `<` to
    // the next `>` would swallow the pill's open tag.
    const template = [
      '<p>{{ a < b }} and 3 < 4 <DsPill class="real">new</DsPill></p>',
      '<DsPill class="second">two</DsPill>'
    ].join('\n');
    const pills = elementsOf(template, 'DsPill');
    expect(pills.map((p) => p.tag)).toEqual(['<DsPill class="real">', '<DsPill class="second">']);
  });

  test('treats a `<` inside an interpolation as an operator, not a tag', () => {
    const template = '<p>{{ a<b }} text <DsPill class="real">new</DsPill></p>';
    const pills = elementsOf(template, 'DsPill');
    expect(pills).toHaveLength(1);
    expect(pills[0].tag).toBe('<DsPill class="real">');
    expect(pills[0].html).toBe('<DsPill class="real">new</DsPill>');
  });

  test('returns a nested element and closes the outer one on its own tag', () => {
    const template =
      '<DsPill class="outer">a <DsPill class="inner">x</DsPill> b</DsPill><DsPill class="next">c</DsPill>';
    const pills = elementsOf(template, 'DsPill');
    expect(pills.map((p) => p.tag)).toEqual([
      '<DsPill class="outer">',
      '<DsPill class="inner">',
      '<DsPill class="next">'
    ]);
    expect(pills[0].html).toBe('<DsPill class="outer">a <DsPill class="inner">x</DsPill> b</DsPill>');
    expect(pills[1].html).toBe('<DsPill class="inner">x</DsPill>');
  });

  test('does not match a hyphen-suffixed sibling tag (#3238)', () => {
    const template = '<ds-pill>real</ds-pill><ds-pill-group>other</ds-pill-group>';
    expect(elementsOf(template, 'ds-pill').map((p) => p.tag)).toEqual(['<ds-pill>']);
  });

  test('closes the element on its own tag past a hyphen-suffixed child tag (#3238)', () => {
    const template = '<ds-status-tag><ds-status-tag-draft>x</ds-status-tag-draft>mid</ds-status-tag>after';
    const tags = elementsOf(template, 'ds-status-tag');
    expect(tags.map((p) => p.tag)).toEqual(['<ds-status-tag>']);
    expect(tags[0].html).toBe('<ds-status-tag><ds-status-tag-draft>x</ds-status-tag-draft>mid</ds-status-tag>');
  });

  test('throws on a name that cannot anchor an open tag (#3241)', () => {
    // A typo'd or empty name would otherwise answer [] silently and the
    // consuming gate would pass over a component it never checked.
    const template = '<DsPill class="real">new</DsPill>';
    for (const bad of ['', '   ', 'Ds Pill', '<DsPill', 'pill(', undefined, null]) {
      expect(() => elementsOf(template, bad)).toThrow(TypeError);
    }
  });

  test('a well-formed name with no match still answers [] (#3241)', () => {
    // Absence checks are a legitimate consumer: the throw is for names that
    // cannot anchor a tag at all, not for names the template lacks.
    const template = '<DsPill class="real">new</DsPill>';
    expect(elementsOf(template, 'DsGone')).toEqual([]);
  });

  test('a dotted custom element is not the element it starts with (#3253)', () => {
    // `<ds-pill.foo>` is a distinct tag name: the tag anchor rejected
    // `.` only as part of the name, so `ds-pill` matched it.
    expect(elementsOf('<ds-pill.foo>x</ds-pill.foo>', 'ds-pill')).toEqual([]);
    expect(elementsOf('<ds-pill>x</ds-pill>', 'ds-pill')).toHaveLength(1);
    // a colon-namespaced name is distinct too
    expect(elementsOf('<ds-pill:foo>x</ds-pill:foo>', 'ds-pill')).toEqual([]);
    // a dotted name that looks like a void element is not the void element:
    // `<link.foo>` is one tag, and it closes on its own close tag
    expect(elementsOf('<link.foo>x</link.foo>TAIL', 'link.foo').map((e) => e.html)).toEqual(['<link.foo>x</link.foo>']);
  });

  test('an element closes on a differently-cased close tag (#3257)', () => {
    // Vue's parser matches a close tag against the open stack
    // case-insensitively: `<div>x</DIV>` is a closed native div and
    // `<DsPill>x</dspill>` a closed component. The reader compared the two
    // case-sensitively, so a valid template read as unclosed — and an
    // unclosed element spans to the end of the template.
    expect(elementsOf('<div>x</DIV>tail', 'div').map((e) => e.html)).toEqual(['<div>x</DIV>']);
    expect(elementsOf('<DsPill>x</dspill>tail', 'DsPill').map((e) => e.html)).toEqual(['<DsPill>x</dspill>']);
  });

  test('a void element closes nothing and nests nothing (#3257)', () => {
    // Vue ignores the close of a void tag (`</link>` closes nothing) and a
    // void element nests nothing (`<link>` is a leaf). The reader's
    // case-insensitive counter matched both against a component named like
    // the void element, so it closed early or never closed at all.
    expect(elementsOf('<Link>a</link>b</Link>', 'Link').map((e) => e.html)).toEqual(['<Link>a</link>b</Link>']);
    expect(elementsOf('<Link>text<link>x</Link>tail', 'Link').map((e) => e.html)).toEqual(['<Link>text<link>x</Link>']);
  });
});

describe('scanElements — unclosed elements (#3242)', () => {
  test('an element with no close at all spans to the template end, not to its open tag', () => {
    // A truncated html would make a downstream empty-content verdict fire
    // against evidence the reader cut off.
    const template = '<DsModal class="x">body text<dt>item</dt>tail';
    const rows = elementsOf(template, 'DsModal');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe(template);
  });

  test('an element whose only close matches nothing spans to the template end (#3242, #3262)', () => {
    // `</div>` closes nothing — Vue drops an end tag that matches no open
    // element ("Invalid end tag") — so the element is still open when the
    // template ends. Its markup then runs to the template end rather than
    // being cut to its open tag: a truncated html would make a downstream
    // empty-content verdict fire against cut-off evidence.
    const template = '<DsModal>body</div>tail<span/>';
    const rows = elementsOf(template, 'DsModal');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe(template);
  });

  test('a close tag that carries attributes closes the element (#3268)', () => {
    // HTML5 ignores the attributes of an end tag, and so does Vue's parser:
    // `</div foo>` closes the div, with no error at all. The reader rejected
    // the close, so the element never closed and its markup swallowed the
    // sibling after it — a false green for a gate that looks for the chip in
    // the row.
    const template = '<div>a</div foo><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'div').map((e) => e.html)).toEqual(['<div>a</div foo>']);
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
    expect(elementsWithClass(template, 'ds-pill')).toHaveLength(1);
  });

  test('a well-formed element after an unclosed one is still found', () => {
    const template = '<DsModal>unclosed<dt>x</dt><DsPill class="next">ok</DsPill>';
    const rows = elementsOf(template, 'DsModal');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe(template);
    const pills = elementsOf(template, 'DsPill');
    expect(pills.map((p) => p.tag)).toEqual(['<DsPill class="next">']);
    expect(pills[0].html).toBe('<DsPill class="next">ok</DsPill>');
  });

  test('a void element spans its open tag only — it has no close tag to find', () => {
    // The unclosed fallback must not apply to tags that are legitimately
    // unclosed: an `<input>` or `<img>` would otherwise swallow the rest of
    // the template.
    const template = '<input class="x">tail<p>after</p>';
    const rows = elementsOf(template, 'input');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe('<input class="x">');
  });

  test('a void element with a static class spans its open tag only', () => {
    const template = '<img class="okf-x__row" src="a.png">rest<p>after</p>';
    const rows = elementsWithClass(template, 'okf-x__row');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe('<img class="okf-x__row" src="a.png">');
  });

  test('a colon-namespaced tag closes on its own close tag', () => {
    // The name grammar stops at `:`, so `<svg:rect>` was read as `svg` and
    // could never match its `</svg:rect>` close.
    const template = '<svg:rect x="1">a</svg:rect>tail';
    const rows = elementsOf(template, 'svg:rect');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe('<svg:rect x="1">a</svg:rect>');
  });

  test('a PascalCase component named like a void element keeps its full markup', () => {
    // `<Link>` / `<Source>` are Vue components with close tags, not HTML
    // void elements — only the lowercase void spelling is void.
    const template = '<Link class="x">text</Link><p>after</p>';
    const rows = elementsOf(template, 'Link');
    expect(rows).toHaveLength(1);
    expect(rows[0].html).toBe('<Link class="x">text</Link>');
  });

  test('a close-shaped tag carrying a static class is skipped, not returned as an element', () => {
    expect(elementsWithClass('</foo class="a">', 'a')).toEqual([]);
  });

  test('a mixed-case nested component stays out of the native tag depth', () => {
    // Vue resolves an all-uppercase tag as a component, not a native tag:
    // `<DIV>` is a component named DIV, so the outer `<div>` closes on its
    // own `</div>`.
    const template = '<div>A<DIV>x</DIV>B</div>';
    expect(elementsOf(template, 'div').map((r) => r.html)).toEqual([template]);
  });

  test('tag matching is case-sensitive, as Vue SFC templates are', () => {
    // `<DIV>` is a component named DIV and `<Link>` is not `<link>`;
    // matching them case-insensitively would attribute component markup
    // (or a void-truncated component like `<LINK>`) to a native tag.
    expect(elementsOf('<DIV class="x">text</DIV>', 'div')).toEqual([]);
    expect(elementsOf('<Link>x</Link>', 'link')).toEqual([]);
    expect(elementsOf('<LINK>label</LINK>', 'link')).toEqual([]);
  });
});

describe('scanElements — the element span follows Vue’s parser (#3259, #3262, #3268)', () => {
  test('an element whose only close is a void one closes at its parent’s close tag (#3259)', () => {
    // Vue ignores the close of a void tag (`</link>` closes nothing), so the
    // component is still open when its parent closes — and Vue closes it
    // THERE, at the parent’s close tag. The reader counted the void close as
    // no close at all and ran the element’s markup to the end of the
    // template, so it carried content lying OUTSIDE its parent.
    const template = '<div><Link></link></div><p>after</p>';
    expect(elementsOf(template, 'Link').map((e) => e.html)).toEqual(['<Link></link>']);
    // the sibling after the parent is the parent’s sibling, not the
    // component’s content
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p>after</p>']);
  });

  test('a void close is not content, and neither is a close that matches nothing (#3262)', () => {
    // Vue drops the close of a void tag, and it drops an end tag that
    // matches no open element ("Invalid end tag"). Neither is a child, so
    // the element renders empty — the reader read them as content.
    expect(elementsOf('<DsPill></link></DsPill>', 'DsPill').map((e) => e.html)).toEqual(['<DsPill></link></DsPill>']);
    expect(elementsOf('<DsPill></LINK></DsPill>', 'DsPill').map((e) => e.html)).toEqual(['<DsPill></LINK></DsPill>']);
    expect(elementsOf('<DsPill></link foo></DsPill>', 'DsPill').map((e) => e.html)).toEqual([
      '<DsPill></link foo></DsPill>'
    ]);
    expect(elementsOf('<DsPill></div></DsPill>', 'DsPill').map((e) => e.html)).toEqual(['<DsPill></div></DsPill>']);
  });

  test('a differently-cased close still closes the component it names (#3257, #3262)', () => {
    // `</LINK>` is not a void name — Vue’s `isVoidTag` is case-sensitive —
    // so it closes the `<Link>` component it matches on the open stack,
    // case-insensitively like Vue does.
    expect(elementsOf('<Link>a</LINK>b', 'Link').map((e) => e.html)).toEqual(['<Link>a</LINK>']);
  });

  test('the close of a void element closes nothing even with whitespace (#3257)', () => {
    // the close-tag reader allows whitespace after `</` — `</ link>` is the
    // void element's close all the same, and closes nothing
    expect(elementsOf('<Link>a</ link>b</Link>', 'Link').map((e) => e.html)).toEqual(['<Link>a</ link>b</Link>']);
  });

  test('a parent’s close implies the close of EVERY element it leaves open (#3259)', () => {
    // `<div><b><span>x</div>` leaves two elements open when the div closes:
    // Vue closes both of them THERE, at the div's close tag — not only the
    // innermost one. The reader closed only the innermost and let the outer
    // one run past its parent.
    const template = '<div><b><span>x</div>after';
    expect(elementsOf(template, 'span').map((e) => e.html)).toEqual(['<span>x']);
    expect(elementsOf(template, 'b').map((e) => e.html)).toEqual(['<b><span>x']);
    expect(elementsOf(template, 'div').map((e) => e.html)).toEqual(['<div><b><span>x</div>']);
  });

  test('the text after the last tag is the open element’s own (#3242)', () => {
    // the element is never closed and the template ends right after its
    // text: the text is still the element's own, so the element renders
    // content and the reader must not report it empty
    const rows = scanElements('<DsPill>text', () => true);
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toBe('text');
    expect(rows[0].children).toBe(0);
  });

  test('a `<` that opens no tag is text, and it is counted once (#3242)', () => {
    // `a < b` is an expression, not a tag: the `<` is part of the text, and
    // the text belongs to the element that is open
    const rows = scanElements('<div>a < b</div>', () => true);
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toBe('a < b');
    // the same at the end of the template, where no tag follows
    expect(scanElements('<div>x < y', () => true)[0].text).toBe('x < y');
  });

  test('a close tag ends at its first `>`, quotes and all (#3268)', () => {
    // Vue's after-closing-tag-name state ignores everything after the name,
    // quotes included: `</div title="a>b">` ends the div at the `>` INSIDE
    // the value, and the `c</div>` after it is text plus a dropped end tag
    const template = '<div>a</div title="a>b">c</div>';
    expect(elementsOf(template, 'div').map((e) => e.html)).toEqual(['<div>a</div title="a>']);
  });

  test('a close tag may carry whitespace after the `</` (#3262)', () => {
    // VUE's tokenizer skips the whitespace (HTML5 would treat `</ div>` as
    // a bogus comment): `</ div>` closes the div, so the sibling after it is
    // the div's SIBLING and not its content
    const template = '<div>x</ div><p>y</p>';
    expect(elementsOf(template, 'div').map((e) => e.html)).toEqual(['<div>x</ div>']);
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p>y</p>']);
  });
});

describe('scanElements — the reader-shape divergences follow Vue’s tokenizer (#3289, #3290, #3291)', () => {
  test('an unquoted value ending in `/` is value text, not a self-closing tag (#3289)', () => {
    // Vue's stateInAttrValueNoQuotes ends an unquoted value on whitespace or
    // `>` only: the `/` of `<div a=1/>` rides the value and the element stays
    // open, with the text after it as its content. The suffix check read the
    // tag as self-closing and cut the element at its open tag.
    expect(elementsOf('<div a=1/>text</div>', 'div').map((e) => e.html)).toEqual(['<div a=1/>text</div>']);
    expect(scanElements('<div a=1/>text</div>', () => true)[0].text).toBe('text');
    // whitespace after the `/` keeps the element open the same way
    expect(elementsOf('<div a=1/ >text</div>', 'div').map((e) => e.html)).toEqual(['<div a=1/ >text</div>']);
    // a QUOTED value ending in `/` with the `>` right after was misread too:
    // the tag text ends `/>' and the suffix check read a self-closing tag
    // where Vue closes the value at its quote and the `>` opens nothing
    expect(elementsOf('<div a="b/">text</div>', 'div').map((e) => e.html)).toEqual(['<div a="b/">text</div>']);
  });

  test('a real self-closing tag still closes itself (#3289)', () => {
    expect(elementsOf('<div class="a"/>x</div>', 'div').map((e) => e.html)).toEqual(['<div class="a"/>']);
    expect(elementsOf('<div />text</div>', 'div').map((e) => e.html)).toEqual(['<div />']);
    expect(elementsOf('<br a=1/>', 'br').map((e) => e.html)).toEqual(['<br a=1/>']);
    // a `/` right after the name is the attribute machine's unexpected
    // solidus: `<div/x>` opens the div and reads `x` as an attribute name
    expect(elementsOf('<div/x>t</div>', 'div').map((e) => e.html)).toEqual(['<div/x>t</div>']);
  });

  test('a `/` inside a close tag’s name folds into the name and the tag is dropped (#3291)', () => {
    // Vue's stateInClosingTagName ends the name on `>` or whitespace only,
    // so `</div/>` names `div/` — it matches nothing on the open stack and is
    // dropped as an invalid end tag (error 23), leaving the element open.
    // The reader read `div` and closed the element early.
    expect(elementsOf('<div>x</div/>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div/>y</div>']);
    expect(elementsOf('<div>x</div/y>z</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div/y>z</div>']);
    expect(elementsOf('<div>x</ div/>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</ div/>y</div>']);
    expect(elementsOf('<div>x</div/ >y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div/ >y</div>']);
    // a `/`-free close with attributes still closes (#3268's pin, unchanged)
    expect(elementsOf('<div>x</div foo>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div foo>']);
  });

  test('the RCDATA body of a textarea/title is one text node, not markup (#3290)', () => {
    // Vue's tokenizer reads the body to the matching close as text and never
    // parses it for elements: the span answers for no element here. The
    // reader parsed the body as markup and reported a child the browser
    // never renders.
    expect(elementsWithClass('<textarea><span class="x"></span></textarea>', 'x')).toEqual([]);
    const ta = scanElements('<textarea><span class="x"></span></textarea>', () => true);
    expect(ta).toHaveLength(1);
    expect(ta[0].text).toBe('<span class="x"></span>');
    expect(ta[0].children).toBe(0);
    expect(ta[0].html).toBe('<textarea><span class="x"></span></textarea>');
    expect(elementsOf('<title><span class="x"></span></title>', 'span')).toEqual([]);
    expect(scanElements('<title><span class="x"></span></title>', () => true)[0].text).toBe('<span class="x"></span>');
    // a `<` inside the body that opens no close tag is body text
    expect(scanElements('<textarea>a<b and c</textarea>', () => true)[0].text).toBe('a<b and c');
    // attributes on the open tag read the same
    expect(scanElements('<textarea class="x">body</textarea>', () => true)[0].text).toBe('body');
    // the close may carry attributes; the tail after it is outside
    expect(elementsOf('<textarea>a</textarea foo>b</textarea>', 'textarea').map((e) => e.html)).toEqual([
      '<textarea>a</textarea foo>'
    ]);
    // the close matches case-insensitively
    expect(elementsOf('<textarea>a</TEXTAREA>b', 'textarea').map((e) => e.html)).toEqual(['<textarea>a</TEXTAREA>']);
    // the FIRST close ends the body: a nested open is body text
    expect(scanElements('<textarea><textarea></textarea></textarea>', () => true)[0].text).toBe('<textarea>');
  });

  test('a lookalike close is body text, and a missing close runs to the template end (#3290)', () => {
    // Vue's stateInRCDATA resets to text when the delimiter after `</textarea`
    // is neither whitespace nor `>` — and its whitespace is the ASCII five,
    // so a lookalike byte (\u000b, \u00a0) resets to text as well
    expect(scanElements('<textarea>a</textareaX>b</textarea>', () => true)[0].text).toBe('a</textareaX>b');
    expect(scanElements('<textarea>a</textarea/>b</textarea>', () => true)[0].text).toBe('a</textarea/>b');
    expect(scanElements('<textarea>a</textarea\u000b>b</textarea>', () => true)[0].text).toBe('a</textarea\u000b>b');
    // unterminated RCDATA: the body runs to the end, the element with it
    const rows = scanElements('<textarea>unclosed tail', () => true);
    expect(rows[0].text).toBe('unclosed tail');
    expect(rows[0].html).toBe('<textarea>unclosed tail');
  });

  test('the RCDATA entry follows the tokenizer’s exact dispatch, not a case-insensitive name test (#3290)', () => {
    // the dispatch compares the RAW BYTES after `<`: a lowercase `t`, then a
    // lowercase `i`/`e`, the rest of the name case-insensitively. `<Title>`
    // and `<tItle>` fail the byte test and are normal elements — their
    // bodies ARE parsed for markup, the way the oracle parses them.
    expect(elementsOf('<Title><span class="x"></span></Title>', 'span')).toHaveLength(1);
    expect(elementsOf('<tItle><span class="x"></span></tItle>', 'span')).toHaveLength(1);
    // the mixed-case spellings that pass the byte test enter RCDATA
    expect(elementsOf('<tiTle><span class="x"></span></tiTle>', 'span')).toEqual([]);
    expect(elementsOf('<teXtarea><span class="x"></span></teXtarea>', 'span')).toEqual([]);
    // a longer name never matches the sequence
    expect(elementsOf('<title2><span></span></title2>', 'span')).toHaveLength(1);
    expect(elementsOf('<title.foo><span></span></title.foo>', 'span')).toHaveLength(1);
  });

  test('a self-closing textarea/title enters no RCDATA (#3290)', () => {
    // Vue's stateInSelfClosingTag clears the RCDATA mode: the element closes
    // on its own `/>` and the `</textarea>` after it is a dropped end tag
    expect(elementsOf('<textarea/>x</textarea>', 'textarea').map((e) => e.html)).toEqual(['<textarea/>']);
  });
});

describe('scanElements — the tokenizer follow-ups (#3298, #3299, #3300, #3301, #3302)', () => {
  test('the body of a style/script is one text node, never markup (#3298)', () => {
    // Vue enters RAWTEXT after a `<style>` open tag (and reads `<script>`'s
    // body as one opaque text node): the body is never parsed for elements,
    // the way the oracle parses it. The reader parsed the body as markup.
    expect(elementsWithClass('<style><span class="x"></span></style>', 'x')).toEqual([]);
    const st = scanElements('<style><span class="x"></span></style>', () => true);
    expect(st).toHaveLength(1);
    expect(st[0].text).toBe('<span class="x"></span>');
    expect(st[0].children).toBe(0);
    expect(st[0].html).toBe('<style><span class="x"></span></style>');
    expect(elementsOf('<style><span class="x"></span></style>', 'span')).toEqual([]);
    expect(scanElements('<script>if (a < b) {}</script>', () => true)[0].text).toBe('if (a < b) {}');
    // a close sequence carried by a script string hides no element from the scan
    expect(elementsWithClass('<template><script>var x = "<span class=y>";</script></template>', 'y')).toEqual([]);
    // attributes on the open tag read the same, the close may carry
    // attributes and ends at its first `>`, and it matches case-insensitively
    expect(scanElements('<style scoped>a{}</style>', () => true)[0].text).toBe('a{}');
    expect(elementsOf('<style>a</style foo>b</style>', 'style').map((e) => e.html)).toEqual(['<style>a</style foo>']);
    expect(elementsOf('<style>a</STYLE>b', 'style').map((e) => e.html)).toEqual(['<style>a</STYLE>']);
    // unterminated RAWTEXT: the body runs to the template end
    expect(scanElements('<style>unclosed tail', () => true)[0].text).toBe('unclosed tail');
  });

  test('RAWTEXT entry follows the same raw-byte dispatch as RCDATA (#3298)', () => {
    // the dispatch compares the RAW BYTES after `<`: a lowercase `s`, then a
    // lowercase `t`/`c`. `<Style>`, `<STYLE>`, `<sTyle>` and `<Script>` fail
    // the byte test and are normal elements — their bodies ARE parsed for
    // markup, the way the oracle parses them.
    expect(elementsOf('<Style><span class="x"></span></Style>', 'span')).toHaveLength(1);
    expect(elementsOf('<STYLE><span class="x"></span></STYLE>', 'span')).toHaveLength(1);
    expect(elementsOf('<sTyle><span class="x"></span></sTyle>', 'span')).toHaveLength(1);
    expect(elementsOf('<Script><span class="x"></span></Script>', 'span')).toHaveLength(1);
    expect(elementsOf('<stYle><span class="x"></span></stYle>', 'span')).toEqual([]);
    expect(elementsOf('<script><span class="x"></span></script>', 'span')).toEqual([]);
    // a longer name never matches the sequence
    expect(elementsOf('<style2><span></span></style2>', 'span')).toHaveLength(1);
  });

  test('a self-closing style enters no RAWTEXT (#3298)', () => {
    // the self-closing verdict clears the RAWTEXT mode the way it clears
    // RCDATA (#3290): the element closes on its own `/>`
    expect(elementsOf('<style/>x</style>', 'style').map((e) => e.html)).toEqual(['<style/>']);
    expect(scanElements('<style/>x</style>', () => true)[0].text).toBe('');
  });

  test('a RAWTEXT close sequence inside an interpolation still ends the body (#3298)', () => {
    // RAWTEXT tracks no interpolation: the first close ends the body even
    // inside `{{ }}` (oracle: the style spans `<style>{{ a</style>`). RCDATA
    // is the opposite — the tokenizer protects the close inside the
    // interpolation, so the textarea spans the whole input with one
    // interpolation child (contrast pin, oracle-confirmed).
    expect(scanElements('<style>{{ a</style> }}</style>', () => true)[0].html).toBe('<style>{{ a</style>');
    expect(scanElements('<textarea>{{ a</textarea> }}</textarea>', () => true)[0].html).toBe(
      '<textarea>{{ a</textarea> }}</textarea>'
    );
  });

  test('a comment inside an RCDATA/RAWTEXT body is body text (#3299)', () => {
    // Vue parses NO comment inside an RCDATA body: the bytes are the
    // element's literal content. The reader's global comment strip dropped
    // them before the scan, so the body lost its bytes.
    expect(scanElements('<textarea><!-- x --></textarea>', () => true)[0].text).toBe('<!-- x -->');
    expect(scanElements('<title>a<!-- b --></title>', () => true)[0].text).toBe('a<!-- b -->');
    expect(scanElements('<script><!-- x --></script>', () => true)[0].text).toBe('<!-- x -->');
    expect(scanElements('<textarea><!-- x --></textarea>', () => true)[0].html).toBe('<textarea><!-- x --></textarea>');
  });

  test('a markup comment is still no content, and no element hides inside one (#3299)', () => {
    // the scan-time skip keeps the global strip's answers: the commented-out
    // pill stays unmatched and the comment bytes are no element's text —
    // they stay in the SPAN, the way the oracle's span carries them
    expect(
      elementsOf('<!-- note > <DsPill>old</DsPill> --><DsPill class="real">new</DsPill>', 'DsPill').map((e) => e.tag)
    ).toEqual(['<DsPill class="real">']);
    const rows = scanElements('<div>a<!-- c -->b</div>', () => true);
    expect(rows[0].text).toBe('ab');
    expect(rows[0].html).toBe('<div>a<!-- c -->b</div>');
    expect(rows[0].children).toBe(0);
  });

  test('whitespace inside the self-closing state stays self-closing (#3300)', () => {
    // Vue's stateInSelfClosingTag stays in the state on whitespace: `<div/ >`
    // self-closes at its `>`, where the HTML5 fallback read an open tag and
    // swallowed the content.
    expect(elementsOf('<div/ >text</div>', 'div').map((e) => e.html)).toEqual(['<div/ >']);
    expect(elementsOf('<div /  >text</div>', 'div').map((e) => e.html)).toEqual(['<div /  >']);
    expect(scanElements('<div/ >text</div>', () => true)[0].text).toBe('');
    // the RCDATA gate follows for free: a self-closing title enters no RCDATA
    expect(elementsOf('<title/ >body</title>', 'title').map((e) => e.html)).toEqual(['<title/ >']);
    expect(scanElements('<title/ ><b>x</b>', () => true)).toHaveLength(2);
  });

  test('a lookalike byte after the `/` falls back to attribute reading (#3300)', () => {
    // the stay-in-state test is Vue's ASCII-five whitespace: `\u00a0` is an
    // attribute-NAME character, the way the oracle reads it
    expect(elementsOf('<div /\u00a0>text</div>', 'div').map((e) => e.html)).toEqual(['<div /\u00a0>text</div>']);
  });

  test('junk characters in a close tag name fold into the name and the tag is dropped (#3301)', () => {
    // Vue's stateInClosingTagName folds EVERY non-whitespace non-`>` byte
    // into the name: `</div!>` names `div!`, matches nothing and is dropped,
    // leaving the element open. The reader stopped the name at `!` and
    // closed the div early. A lookalike byte folds the same way, and a name
    // that ends on real whitespace still closes (#3268).
    expect(elementsOf('<div>x</div!>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div!>y</div>']);
    expect(scanElements('<div>x</div!>y</div>', () => true)[0].text).toBe('xy');
    expect(elementsOf('<div>x</div !>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div !>']);
    expect(elementsOf('<div>x</div\u00a0!>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</div\u00a0!>y</div>']);
  });

  test('a lookalike byte after `</` is a bogus comment, not a skipped byte (#3302)', () => {
    // Vue's stateBeforeClosingTagName skips the ASCII five only: `\u000b`
    // and `\u00a0` fall to the bogus-comment state and the whole tag is
    // dropped, leaving the element open. The reader skipped them and closed
    // the div.
    expect(elementsOf('<div>x</\u000bdiv>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</\u000bdiv>y</div>']);
    expect(elementsOf('<div>x</\u00a0div>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</\u00a0div>y</div>']);
    // the ASCII five still skip — `</ div>`'s pin (#3262), byte for byte
    expect(elementsOf('<div>x</\tdiv>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</\tdiv>']);
    expect(elementsOf('<div>x</\ndiv>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</\ndiv>']);
    expect(elementsOf('<div>x</ div>y</div>', 'div').map((e) => e.html)).toEqual(['<div>x</ div>']);
  });

  test('an interpolation lookalike inside a comment starts no pairing (comment-aware blanking)', () => {
    // the `{{` inside the comment is consumed by the comment state, so the
    // real `}}` after the comment must not pair with it and blank the tags
    // in between — the oracle finds the `<b>` (an earlier cut of this reader
    // lost it to the pairing)
    const t = "<div><!-- {{ --></div><b>{{ 'x' }}</b>";
    expect(elementsOf(t, 'b').map((e) => e.tag)).toEqual(['<b>']);
    expect(elementsOf(t, 'div').map((e) => e.html)).toEqual(['<div><!-- {{ --></div>']);
    // a real interpolation still blanks its own `<`, even one holding a
    // comment-shaped run (the oracle reads no `<b>` there)
    expect(elementsOf('{{ <!-- --> <b>x</b> }}', 'b')).toEqual([]);
  });

  test('a close sequence inside a comment bytes still ends an RCDATA body', () => {
    // Vue parses no comment inside an RCDATA body — but it still TRACKS the
    // interpolation: the `{{` inside comment-shaped bytes opens one, and the
    // close sequence inside it is protected (oracle: the textarea spans
    // `<textarea><!-- {{ x --> </textarea> y }} z</textarea>` over the
    // whole input, its interpolation covering the first close)
    expect(scanElements('<textarea><!-- {{ x --> </textarea> y }} z</textarea>', () => true)[0].html).toBe(
      '<textarea><!-- {{ x --> </textarea> y }} z</textarea>'
    );
    // a close inside comment bytes with no interpolation still ends the
    // body: the first `</textarea>` ends it even inside `<!-- … -->`
    // (oracle: the textarea spans `<textarea><!-- </textarea>`)
    expect(elementsOf('<textarea><!-- </textarea> --></textarea>', 'textarea').map((e) => e.html)).toEqual([
      '<textarea><!-- </textarea>'
    ]);
    // the tracking starts at the BODY start: a `{{` inside the open tag's
    // attribute region is tag-state text and opens no pairing, so the close
    // after it ends the body (oracle: `<textarea a="<!-- {{ x --> ">y` ends
    // at the close — the pairing protects nothing there)
    expect(elementsOf('<textarea a="<!-- {{ x --> ">y</textarea> }}', 'textarea').map((e) => e.html)).toEqual([
      '<textarea a="<!-- {{ x --> ">y</textarea>'
    ]);
    expect(elementsOf('<textarea a={{ x --> b >y</textarea> }}', 'textarea').map((e) => e.html)).toEqual([
      '<textarea a={{ x --> b >y</textarea>'
    ]);
    expect(elementsOf('<title a="<!-- {{ t --> ">t</title> }}', 'title').map((e) => e.html)).toEqual([
      '<title a="<!-- {{ t --> ">t</title>'
    ]);
  });

  test('an abrupt close (`<!-->`) is one comment for the pairing too', () => {
    // the comment reader closes `<!-->` at its own `>` — a lazy-strip regex
    // cannot (its `-->` overlaps the opener, so the regex ran into the next
    // `-->` and swallowed `{{ <b -->` into the span, suppressing the
    // pairing and exposing a phantom `<b -->` element). The oracle reads
    // the comment [0..5], the interpolation over `<b -->`, and `<i>` as the
    // only element.
    expect(elementsOf('<!--> {{ <b --> }}<i>x</i>', 'b')).toEqual([]);
    expect(elementsOf('<!--> {{ <b --> }}<i>x</i>', 'i').map((e) => e.tag)).toEqual(['<i>']);
  });

  test('a truncated open tag at EOF is no element and no text (#3309)', () => {
    // Vue's trailing-data emit skips the tag states: `<div`, `<div ` and
    // `<div a=x` at template end render NOTHING — no element, no text
    // (oracle: `parse('<div a=x')` yields no nodes at all, error 9@8). The
    // reader made the truncated tag an element spanning to EOF. A VOID
    // name truncates the same way — the break sits before the void
    // handling (oracle: `<img src=x` yields no nodes).
    expect(elementsOf('<div a=x', 'div')).toEqual([]);
    expect(elementsOf('<img src=x', 'img')).toEqual([]);
    expect(elementsOf('<div ', 'div')).toEqual([]);
    expect(elementsOf('<div', 'div')).toEqual([]);
    // the text BEFORE the truncated tag stays attributed to the element it
    // sits in, and that element spans to EOF (oracle: the div spans [0..9],
    // its text "x " at [5..7])
    const rows = scanElements('<div>x <d', () => true);
    expect(rows).toHaveLength(1);
    expect(rows[0].tag).toBe('<div>');
    expect(rows[0].text).toBe('x ');
    expect(rows[0].children).toBe(0);
    expect(rows[0].html).toBe('<div>x <d');
    // a `>` swallowed by an unterminated quoted value still truncates: the
    // tag TEXT ends with `>` but the machine never reached a return state
    // (oracle: `<div a=">` yields zero nodes, `<div>x<div a='>` yields the
    // outer div alone, no child — the verdict is the machine's exhaustion
    // flag, not a suffix test)
    expect(scanElements('<div a=">', () => true)).toEqual([]);
    const nested = scanElements("<div>x<div a='>", () => true);
    expect(nested).toHaveLength(1);
    expect(nested[0].tag).toBe('<div>');
    expect(nested[0].text).toBe('x');
    expect(nested[0].children).toBe(0);
    // a truncated CLOSE tag still closes, the way the oracle reads it
    expect(elementsOf('<div>x</div', 'div').map((e) => e.html)).toEqual(['<div>x</div']);
    // and the CLOSE branch runs BEFORE the truncation break, the way the
    // oracle reads it: junk after a close tag's name is end-tag attributes
    // the close ignores, so the tag ends at its FIRST `>` and the sibling
    // text after it is read (oracle: the div spans [0..17], "tail" is
    // sibling text). Break-first would close the div at EOF instead.
    expect(elementsOf('<div>x</div and >tail', 'div').map((e) => e.html)).toEqual(['<div>x</div and >']);
    expect(scanElements('<div>x</div and >tail', () => true)).toHaveLength(1);
    // and a truncated tag after a CLOSED template leaks nothing backwards:
    // the reader before this fix made `<d` an element here too
    expect(elementsOf('<div>x</div><d', 'div').map((e) => e.html)).toEqual(['<div>x</div>']);
    expect(elementsOf('<div>x</div><d', 'd')).toEqual([]);
  });
});

describe('scanElements — W-A294 follow-ups (#3304, #3305, #3306)', () => {
  test('a `<!…>` bogus comment is no text and no element (#3304)', () => {
    // Vue's declaration state (stateInDeclaration) consumes `<!foo>` to the
    // first `>` and emits NOTHING — no node, no text (oracle: the div renders
    // `x` only). The reader took the text path for a `<` that fails
    // startsTag, so the bytes landed in the element's text.
    expect(scanElements('<div><!foo>x</div>', () => true)[0].text).toBe('x');
    expect(scanElements('<div><!DOCTYPE html>x</div>', () => true)[0].text).toBe('x');
    // `<!-x>` (one dash) is the declaration state too: `<!` + `-` + a
    // non-`-` byte falls out of the comment opener
    expect(scanElements('<div><!-x>y</div>', () => true)[0].text).toBe('y');
    // no element hides inside the consumed bytes either
    expect(elementsOf('<div><!foo><DsPill class="x">p</DsPill></div>', 'DsPill').map((e) => e.tag)).toEqual([
      '<DsPill class="x">'
    ]);
    // the bytes stay in the span, the way a comment's do
    expect(scanElements('<div><!foo>x</div>', () => true)[0].html).toBe('<div><!foo>x</div>');
    expect(scanElements('<div><!foo>x</div>', () => true)[0].children).toBe(0);
  });

  test('an unterminated `<!…>` / `<?…>` is the trailing-data text emit (#3304)', () => {
    // with no `>` the tokenizer's handleTrailingData emits the rest as text —
    // the bytes AFTER the `!`/`?` (the section start), to the end of the
    // template (oracle: `<div><!foo tail` renders the text `foo tail`)
    expect(scanElements('<div><!foo tail', () => true)[0].text).toBe('foo tail');
    expect(scanElements('<div><?php tail', () => true)[0].text).toBe('php tail');
    // a `<!` at the very end carries no text — the section start is EOF
    expect(scanElements('<div>x<!', () => true)[0].text).toBe('x');
  });

  test('a `<?…>` processing instruction is no text (#3304)', () => {
    // Vue reports an error on `<?` in HTML (XML-only, error 21) and drops the
    // node — the div renders `ab` (oracle). The reader keeps reading, the way
    // it does for the other markup Vue refuses outright.
    expect(scanElements('<div>a<?php?>b</div>', () => true)[0].text).toBe('ab');
    expect(elementsOf('<div><?php><DsPill class="x">p</DsPill></div>', 'DsPill').map((e) => e.tag)).toEqual([
      '<DsPill class="x">'
    ]);
  });

  test('a CDATA section is dropped whole (#3304)', () => {
    // Vue consumes `<![CDATA[…]]>` to its OWN terminator (`]]>`) — a `>`
    // inside is section text — and drops the node in HTML mode (error 1,
    // oracle: the div renders `z`). Unterminated, the bytes are dropped to
    // the end with no text emit (oracle: no children at all).
    expect(scanElements('<div><![CDATA[x>y]]>z</div>', () => true)[0].text).toBe('z');
    expect(scanElements('<div><![CDATA[x>y]]>z</div>', () => true)[0].html).toBe('<div><![CDATA[x>y]]>z</div>');
    expect(scanElements('<div><![CDATA[unclosed', () => true)[0].text).toBe('');
  });

  test('a lookalike byte after the tag name folds into the name (#3305)', () => {
    // Vue's isWhitespace is the ASCII five: stateInTagName ends the name on
    // `/`, `>` or the ASCII five ONLY, so `div\u00a0class="x"` is ONE tag
    // name with no props (oracle). The reader's `\s` split the name and read
    // the class attribute — a class gate matched an element the real parse
    // does not have.
    expect(elementsOf('<div\u00a0class="x">t</div>', 'div')).toEqual([]);
    expect(elementsWithClass('<div\u00a0class="x">t</div>', 'x')).toEqual([]);
    // the element exists, named by the whole folded run, and `</div>` does
    // not close it (the names differ) — it spans the whole input
    const el = scanElements('<div\u00a0class="x">t</div>', () => true);
    expect(el).toHaveLength(1);
    expect(el[0].text).toBe('t');
    expect(el[0].html).toBe('<div\u00a0class="x">t</div>');
  });

  test('a lookalike byte in the attribute-name state is a name character (#3305)', () => {
    // stateInAttrName ends the name on `=` or the end-of-tag-section (the
    // ASCII five): ONE attribute `a\u00a0b` with the value `y>z`, not two
    // attributes — and no class attribute the oracle does not have
    expect(elementsOf('<div a\u00a0b="y>z">t</div>', 'div').map((e) => e.tag)).toEqual(['<div a\u00a0b="y>z">']);
    expect(elementsWithClass('<div a\u00a0class="x">t</div>', 'x')).toEqual([]);
  });

  test('a lookalike byte in the attribute-value states is value text (#3305)', () => {
    // stateBeforeAttrValue: `\u00a0` after the `=` STARTS an unquoted value —
    // the tag ends at the `>` inside, the way the oracle reads it
    expect(elementsOf('<div a=\u00a0"x>y">t</div>', 'div').map((e) => e.tag)).toEqual(['<div a=\u00a0"x>']);
    // stateInAttrValueNoQuotes: `\u00a0` is value text — the value runs to
    // the `>` that ends the tag
    expect(elementsOf('<div a=x\u00a0b="y>z">t</div>', 'div').map((e) => e.tag)).toEqual(['<div a=x\u00a0b="y>']);
  });

  test('an unclosed {{ protects the rest of the input (#3306)', () => {
    // Vue's interpolation tracking has no terminator requirement: an unclosed
    // `{{` runs to EOF (the trailing-data emit makes the rest text), so a
    // close after it is PROTECTED — the textarea spans the whole input
    // (oracle: [0..38]). The reader's pairing required a `}}`, so the close
    // ended the body early.
    expect(scanElements('<textarea>{{ unclosed </textarea> tail', () => true)[0].html).toBe(
      '<textarea>{{ unclosed </textarea> tail'
    );
    expect(scanElements('<textarea>{{ unclosed </textarea> tail', () => true)[0].text).toBe(
      '{{ unclosed </textarea> tail'
    );
    // the markup path behaves the same: everything after the unclosed `{{` is
    // text (oracle: the div's one child is the text `{{ a <b>x</b></div>`)
    const el = scanElements('<div>{{ a <b>x</b></div>', () => true);
    expect(el).toHaveLength(1);
    expect(el[0].text).toBe('{{ a <b>x</b></div>');
    expect(el[0].html).toBe('<div>{{ a <b>x</b></div>');
    expect(elementsOf('<div>{{ a <b>x</b></div>', 'b')).toEqual([]);
    // a closed pairing still blanks only its own span
    expect(elementsOf('<div>{{ a }} <b>x</b></div>', 'b')).toHaveLength(1);
  });

  test('a {{ inside a tag’s markup is tag-state text and opens no pairing', () => {
    // Vue's interpolation dispatch lives in the TEXT states only: a `{{`
    // inside an open tag's attribute region is attribute text, whether the
    // pairing it would form is unclosed (the reader blanked the rest of the
    // input — a regression the first #3306 cut carried) or closed (the
    // reader blanked the markup between — pre-existing). The oracle renders
    // the <b> in both, with the attribute read whole.
    expect(elementsOf('<div title="{{ x "> <b class="y">t</b>', 'b').map((e) => e.tag)).toEqual(['<b class="y">']);
    expect(elementsOf('<div title="{{ x "> <b class="y">t</b> }}', 'b').map((e) => e.tag)).toEqual(['<b class="y">']);
    expect(attributesOf('<div title="{{ x ">')).toEqual([{ name: 'title', value: '{{ x ', hasValue: true }]);
    // a text-state `{{` still protects the rest of the input (#3306)
    expect(elementsOf('<div title="a"> {{ y <b>x</b>', 'b')).toEqual([]);
  });

  test('a `/` ends an attribute name, the way Vue reads it', () => {
    // Vue's stateInAttrName ends the name on `=` or the end-of-tag-section
    // (`/` included): `a/b="x>y"` is the TWO attributes `a` and `b="x>y"`
    // (oracle: props a, b). The reader folded `/` into the name — one junk
    // attribute — so an attribute gate missed the prop the real parse
    // carries.
    expect(attributesOf('<div a/b="x>y">')).toEqual([
      { name: 'a', value: '', hasValue: false },
      { name: 'b', value: 'x>y', hasValue: true }
    ]);
    // the solidus right after a bare name is the SELF-CLOSING solidus: the
    // attribute is `a` and the tag closes — oracle 3.5.44: props ["a"],
    // isSelfClosing true (#3312). The #3310 fold reaches the same solidus:
    // the folded name ends at the `/` (oracle: props ["=x"]).
    expect(attributesOf('<div a/>')).toEqual([{ name: 'a', value: '', hasValue: false }]);
    expect(attributesOf('<div =x/>')).toEqual([{ name: '=x', value: '', hasValue: false }]);
  });

  test('a bare-name solidus closes the tag: the self-closing verdict intact (#3312)', () => {
    // tagEnd's own attr-name → self-closing transition: `<div a/>` closes
    // itself, so the <p> after it is a SIBLING, not a child. The scan result
    // is located BY TAG, not by position: a misread name drops the tag as an
    // invalid end tag — only the <p> remains — and a position-based [0]
    // would then pass for the wrong reason. (A truncated tag leaves NO
    // elements at all — the tag-map expectation fails just as loud.)
    const rows = scanElements('<div a/><p class="x">t</p>', () => true);
    expect(rows.map((e) => e.tag)).toEqual(['<div a/>', '<p class="x">']);
    expect(rows[0].children).toBe(0);
  });

  test('the pairing guard reads regions in order, not the nearest < alone', () => {
    // The guard's first cut walked BACKWARD to the nearest `<` and
    // classified it — fiction for an INTERIOR `<`: a tag shape inside a
    // comment / PI / CDATA section ran the region to EOF and swallowed a
    // text-state `{{` AFTER the section (oracle: the interpolation renders,
    // no <b>), and a `<` inside a quoted value whose own shape had already
    // closed made the guard accept a pairing the enclosing tag never opens
    // (oracle: the <b class="y"> renders). The walk reads the regions
    // FORWARD, the way the loop consumes them: interior `<`s are never
    // classified — the walk jumps past the region they sit in.
    // a `<` interior to a comment does not extend the comment's region
    expect(elementsOf('<!-- <div title=" --> {{ y <b>x</b> }}', 'b')).toEqual([]);
    expect(elementsOf('<!-- <div title=" --> {{ y <b>x</b>', 'b')).toEqual([]);
    // the same for the processing-instruction and CDATA sections
    expect(elementsOf('<?xml <div title="?> {{ y <b>x</b> }}', 'b')).toEqual([]);
    expect(elementsOf('<![CDATA[<div title="]]> {{ y <b>x</b> }}', 'b')).toEqual([]);
    // a `<` interior to a quoted value does not end the enclosing tag's
    // region — the `{{` stays tag-state text, in both pairing shapes
    expect(elementsOf('<div title="<b>{{ x "> <b class="y">t</b>', 'b').map((e) => e.tag)).toEqual(['<b class="y">']);
    expect(elementsOf('<div title="<b>{{ x "> <b class="y">t</b> }}', 'b').map((e) => e.tag)).toEqual([
      '<b class="y">'
    ]);
  });
});

describe('elementsWithClass', () => {
  test('returns the elements whose static class attribute lists the class', () => {
    const template = [
      '<div class="okf-x__row other"><DsPill class="okf-x__row--off" />text</div>',
      '<li class="okf-x__row">',
      '  <ul><li class="inner">nested same-tag element</li></ul>',
      '  <DsPill>chip</DsPill>',
      '</li>',
      '<span class="okf-x__row-2"></span>',
      '<div :class="[\'okf-x__row\']"></div>',
      '<span v-bind:class="{ \'okf-x__row\': on }"></span>',
      '<i data-class="okf-x__row"></i>',
      '<p class="x-okf-x__row"></p>'
    ].join('\n');
    const rows = elementsWithClass(template, 'okf-x__row');
    expect(rows.map((r) => r.tag)).toEqual(['<div class="okf-x__row other">', '<li class="okf-x__row">']);
    expect(rows[0].html).toBe('<div class="okf-x__row other"><DsPill class="okf-x__row--off" />text</div>');
    // the element closes on its own tag, past a nested element of the same tag
    expect(rows[1].html).toBe(
      [
        '<li class="okf-x__row">',
        '  <ul><li class="inner">nested same-tag element</li></ul>',
        '  <DsPill>chip</DsPill>',
        '</li>'
      ].join('\n')
    );
    expect(elementsWithClass(template, 'row')).toEqual([]);
  });

  test('throws on a class name that is empty or malformed (#3252)', () => {
    // An empty class name matched every element whose class attribute
    // started with whitespace or was empty, and a typo'd one answered []
    // silently — the gate went green over a component it never checked.
    const template = '<div class="okf-x__row">x</div>';
    for (const bad of ['', '   ', 'okf x', 'okf\tx', 'okf\nx', 'okf\fx', 'okf\rx', undefined, null]) {
      expect(() => elementsWithClass(template, bad)).toThrow(TypeError);
    }
    // a selector-shaped token is still a legal class name: the HTML class
    // attribute holds arbitrary tokens, so the guard must not refuse them
    for (const selector of ['.okf-x__row', '#okf-x__row', ':hover', '[data-x]', '*']) {
      expect(() => elementsWithClass(template, selector)).not.toThrow();
    }
    // a well-formed name the template lacks is not an error
    expect(elementsWithClass(template, 'okf-x__other')).toEqual([]);
  });

  test('any token of the class attribute is a class name', () => {
    // the HTML class attribute holds arbitrary tokens — `:hover`, `.foo` and
    // `[hidden]` are class names like any other (jsdom's classList agrees)
    for (const name of [':hover', '.foo', '[hidden]', '*', '#id']) {
      expect(elementsWithClass(`<div class="${name}">x</div>`, name)).toHaveLength(1);
    }
  });

  test('the class tokens are the HTML ones — ASCII whitespace splits them (#3252)', () => {
    // the attribute splits on ASCII whitespace only, so a non-breaking
    // space is part of the token
    expect(elementsWithClass('<div class="a\u00a0b">x</div>', 'a\u00a0b')).toHaveLength(1);
    expect(elementsWithClass('<div class="a\u00a0b">x</div>', 'a')).toEqual([]);
    // CR and FF are ASCII whitespace, so they split the token too
    expect(elementsWithClass('<div class="a\rb">x</div>', 'b')).toHaveLength(1);
    expect(elementsWithClass('<div class="a\fb">x</div>', 'b')).toHaveLength(1);
  });

  test('a class token that only starts with the name is not the name (#3253)', () => {
    // `ds-pill.foo` is ONE class token, not `ds-pill`.
    expect(elementsWithClass('<div class="ds-pill.foo">x</div>', 'ds-pill')).toEqual([]);
    expect(elementsWithClass('<div class="ds-pill">x</div>', 'ds-pill')).toHaveLength(1);
    // a dotted token IS a class of its own
    expect(elementsWithClass('<div class="ds-pill.foo">x</div>', 'ds-pill.foo')).toHaveLength(1);
  });

  test('a single-quoted class attribute is read (#3255)', () => {
    // the matcher read `\sclass="…"` only: a valid single-quoted class
    // attribute was ignored and the element went missing.
    expect(elementsWithClass("<div class='okf-x__row'>x</div>", 'okf-x__row')).toHaveLength(1);
  });

  test('the class value is decoded like the browser reads it (#3260)', () => {
    // The browser — and Vue’s compiler — resolve a character reference
    // BEFORE the value is split into tokens, so `a&#32;b` is the two tokens
    // `a` and `b`. The reader read the value RAW, so it saw one token and
    // answered "no such class" on markup the element really carries — a
    // false offence.
    expect(elementsWithClass('<div class="a&#32;b">x</div>', 'b')).toHaveLength(1);
    expect(elementsWithClass('<div class="a&#32;b">x</div>', 'a')).toHaveLength(1);
    expect(elementsWithClass('<div class="a&#32;b">x</div>', 'a&#32;b')).toEqual([]);
    // a named reference is decoded too
    expect(elementsWithClass('<div class="a&amp;b">x</div>', 'a&b')).toHaveLength(1);
    // a reference WITHOUT its semicolon stays literal inside an attribute
    // value — the HTML rule for attribute values, and the one Vue follows
    expect(elementsWithClass('<div class="a&ampb">x</div>', 'a&ampb')).toHaveLength(1);
    expect(elementsWithClass('<div class="a&ampb">x</div>', 'a&b')).toEqual([]);
  });

  test('the class attribute may be padded and its name cased (#3261)', () => {
    // HTML allows whitespace around the `=`, and lowercases the attribute
    // name — the browser applies `class="a"` to both spellings.
    expect(elementsWithClass('<div class = "ds-pill">x</div>', 'ds-pill')).toHaveLength(1);
    expect(elementsWithClass('<div CLASS="ds-pill">x</div>', 'ds-pill')).toHaveLength(1);
    expect(attributesOf('<div class = "a">')).toEqual([{ name: 'class', value: 'a', hasValue: true }]);
  });

  test('a plain value ends at its quote — HTML has no escape character', () => {
    // `title="a\"` is a normally closed attribute: the quote closes it and
    // the next attribute is read (Vue's tokenizer reads it so)
    expect(elementsWithClass('<div title="a\\" class="ds-pill">x</div>', 'ds-pill')).toHaveLength(1);
    // and the tag itself ends at its own '>' — the rest of the template is
    // not swallowed
    const template = '<div title="a\\">text</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
    // the BOUND spelling walks the same path: the scanner never reads the
    // attribute name, so `:title` behaves like `title`
    const bound = '<div :title="a\\">text</div><p class="ds-pill">second</p>';
    expect(elementsOf(bound, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('a quote away from an `=` opens no value', () => {
    // HTML5: a value opens only right after an `=` — elsewhere a quote is
    // an attribute-name character. Opening one there would swallow the '>'
    // that ends the tag.
    const template = '<div :title="a\\"">x</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('a `=` that follows no attribute name opens no value', () => {
    // HTML5: the `=` of `<div '</='>` belongs to the attribute name, so no
    // value opens and the tag ends at its own '>' (Vue's compiler refuses
    // this markup outright, but the reader must not swallow the template).
    const template = '<div \'</=\'>x</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('a `=` that follows the tag name opens no value', () => {
    // HTML5: the tag name is not an attribute name, so `<div ="x">` opens no
    // value — the tag ends at its own '>' and the sibling after it is still
    // read (Vue reads that sibling too).
    const template = '<div ="x>y</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
    expect(elementsWithClass(template, 'ds-pill')).toHaveLength(1);
  });

  test('a leading `=` folds into the attribute NAME (#3310)', () => {
    // Vue's stateBeforeAttrName treats `=` as the attribute's FIRST name
    // character (unexpected-equals-sign-before-attribute-name), and the NEXT
    // `=` closes the name and opens the value. The reader stopped the name on
    // the `=` and answered an empty name carrying the value `=x` — a prop the
    // real parse does not have.
    expect(attributesOf('<div ==x>')).toEqual([{ name: '=', value: 'x', hasValue: true }]);
    expect(attributesOf('<div ===x>')).toEqual([{ name: '=', value: '=x', hasValue: true }]);
    expect(attributesOf('<div =>')).toEqual([{ name: '=', value: '', hasValue: false }]);
    expect(attributesOf('<div ==>')).toEqual([{ name: '=', value: '', hasValue: true }]);
    // whitespace after the folded `=` still lets the next `=` open the
    // value (oracle: one attr named `=` with the value `x`)
    expect(attributesOf('<div = =x>')).toEqual([{ name: '=', value: 'x', hasValue: true }]);
    // a QUOTE after the folded `=` is a NAME character, not a value opener
    // (HTML5 opens a value only in before-attribute-value state; oracle:
    // one attr named `="x` with no value)
    expect(attributesOf('<div ="x>')).toEqual([{ name: '="x', value: '', hasValue: false }]);
    // an `=` after a REAL name is still value text, untouched
    expect(attributesOf('<div a==x>')).toEqual([{ name: 'a', value: '=x', hasValue: true }]);
    // and the tag scan still ends the tag at its own '>' — the same shape
    // never swallows the sibling (the tagEnd machine reads the leading `=`
    // as a name start already, #3305's family)
    const template = '<div ==x>y</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('the tag name is not an attribute name — text before the tag cannot make it one', () => {
    // the tag's own '<' ends the tag, so text before it cannot turn the tag
    // name into an attribute name — Vue reads the sibling after it as a
    // sibling too.
    const template = 'hello <div ="x>y</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('an unquoted value runs to the tag’s own `>`', () => {
    // `a=b` is ONE unquoted value, so the second `=` is value text and the
    // quote after it opens nothing: the tag ends at its own '>'. HTML5 and
    // Vue read it the same way.
    const template = '<div a=b="c>text</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('a value opens on the HTML5 attribute states, not on a look-back (#3269)', () => {
    // HTML5 opens a value after an attribute NAME, and a name may follow
    // another attribute directly (`<div a="x"b="y>z">`) or a `/`
    // (`<div a/b="x>y">`). The reader’s look-back refused both, so it ended
    // the tag at the `>` INSIDE the value and lost every attribute after
    // it: a lost `class` drops the element from a class-scoped scan, a lost
    // `variant` hides the offence it carries — a MISSED detection, not only
    // a bogus one.
    expect(elementsOf('<div a="x"b="y>z">t</div>', 'div').map((e) => e.tag)).toEqual(['<div a="x"b="y>z">']);
    expect(elementsOf('<div a/b="x>y">t</div>', 'div').map((e) => e.tag)).toEqual(['<div a/b="x>y">']);
    // the attributes after the value the reader used to truncate are read
    expect(elementsWithClass('<div a="x"b="y>z"class="ds-pill">t</div>', 'ds-pill')).toHaveLength(1);
    expect(attributesOf('<div a="x"b="y>z"class="ds-pill">')).toEqual([
      { name: 'a', value: 'x', hasValue: true },
      { name: 'b', value: 'y>z', hasValue: true },
      { name: 'class', value: 'ds-pill', hasValue: true }
    ]);
  });

  test('whitespace may sit between the name and the `=` — the value still opens', () => {
    // HTML5's after-attribute-name state: `a = "b"` is the attribute `a`
    // with the value `b`, so the '>' inside the value does not end the tag.
    const template = '<div a= "b>c">X</div>';
    expect(elementsOf(template, 'div').map((e) => e.tag)).toEqual(['<div a= "b>c">']);
  });

  test('a quote inside an unquoted value opens no value', () => {
    // HTML5: `a=b"c` is ONE unquoted value, so the quote is value text and
    // opens nothing — the tag ends at its own '>'.
    const template = '<div a=b"c>x</div><p class="ds-pill">second</p>';
    expect(elementsOf(template, 'p').map((e) => e.html)).toEqual(['<p class="ds-pill">second</p>']);
  });

  test('a bound value is read up to its quote, and the next attribute with it', () => {
    // the escape removal is load-bearing here: the bound value ends at its
    // quote, so the sibling attribute is still read
    expect(attributesOf('<div :title="a\\" variant="secondary">')).toEqual([
      { name: ':title', value: 'a\\', hasValue: true },
      { name: 'variant', value: 'secondary', hasValue: true }
    ]);
  });

  test('a bound class is not a static one', () => {
    // `:class` carries an expression, not a static list of tokens
    expect(elementsWithClass('<div :class="okf-x__row">x</div>', 'okf-x__row')).toEqual([]);
    expect(elementsWithClass('<div v-bind:class="okf-x__row">x</div>', 'okf-x__row')).toEqual([]);
  });

  test('tagNameOf answers the name of an open tag and null for anything else', () => {
    // the stack-aware parse reads the open tag's name through this helper,
    // so a non-null name for non-markup would close elements on nothing
    expect(tagNameOf('<DsPill class="x">')).toBe('DsPill');
    expect(tagNameOf('text')).toBe(null);
    expect(tagNameOf('</DsPill>')).toBe(null);
  });
});

describe('declarations / declares', () => {
  const body = ' overflow: hidden; text-overflow: ellipsis; flex-wrap: wrap-reverse; padding: 3px 10px ';

  test('declarations is anchored on whole property names', () => {
    expect(declarations(body, 'overflow')).toEqual(['hidden']);
    expect(declarations(body, 'text-overflow')).toEqual(['ellipsis']);
    expect(declarations(body, 'min-width')).toEqual([]);
  });

  test('declares is anchored on whole values (wrap is not wrap-reverse)', () => {
    expect(declares(body, 'overflow', 'hidden')).toBe(true);
    expect(declares(body, 'flex-wrap', 'wrap')).toBe(false);
    expect(declares(body, 'flex-wrap', 'wrap-reverse')).toBe(true);
    expect(declares(body, 'padding', '3px   10px')).toBe(true);
    expect(declarations(null, 'overflow')).toEqual([]);
  });

  test('declarations strips !important and declares folds unquoted value casing', () => {
    expect(declarations('max-width: 100% !important; flex-wrap: WRAP', 'max-width')).toEqual(['100%']);
    expect(declares('max-width: 100% !important', 'max-width', '100%')).toBe(true);
    expect(declares('flex-wrap: WRAP', 'flex-wrap', 'wrap')).toBe(true);
    expect(declares('content: "A"', 'content', '"a"')).toBe(false);
  });

  test('declares lets !important declarations beat later normal ones', () => {
    expect(declares('max-width: 100% !important; max-width: none', 'max-width', '100%')).toBe(true);
    expect(declares('max-width: 100% !important; max-width: none', 'max-width', 'none')).toBe(false);
    expect(declares('max-width: none; max-width: 100% !important', 'max-width', '100%')).toBe(true);
    expect(declares('max-width: none; max-width: 50%', 'max-width', '50%')).toBe(true);
  });

  test('declarations keeps semicolons inside parentheses and quoted strings', () => {
    const value = ' background-image: url("data:image/svg+xml;charset=utf-8,<svg/>"); content: "a;b"; color: red ';
    expect(declarations(value, 'background-image')).toEqual(['url("data:image/svg+xml;charset=utf-8,<svg/>")']);
    expect(declarations(value, 'content')).toEqual(['"a;b"']);
    expect(declarations(value, 'color')).toEqual(['red']);
  });

  test('declares resolves the EFFECTIVE (last) declaration', () => {
    const overridden = ' max-width: 100%; max-width: none; ';
    expect(declares(overridden, 'max-width', '100%')).toBe(false);
    expect(declares(overridden, 'max-width', 'none')).toBe(true);
  });

  test("a nested rule body never fragments into the enclosing rule's declarations", () => {
    // splitDeclarations splits on semicolons at brace depth 0: a nested
    // rule's own declarations are its rule's, not the enclosing rule's — and
    // the brace-blind split used to read them as ghost fragments with
    // garbage values (`gap: 6px } padding: 4px`). A declaration written
    // AFTER a nested rule inside the same body is a documented conservative
    // miss (the remainder stops at the nested rule; the tree carries no
    // nested-rule bodies).
    const body = ' color: red; .b { margin: 2px; gap: 6px } padding: 4px ';
    expect(declarations(body, 'color')).toEqual(['red']);
    expect(declarations(body, 'margin')).toEqual([]);
    expect(declarations(body, 'gap')).toEqual([]);
    expect(declarations(body, 'padding')).toEqual([]);
  });
});
