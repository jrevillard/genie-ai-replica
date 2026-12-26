'use strict';

// The shared CSS source-text reader (#3195). The chip-containment and
// dashboard-card-wrap gates assert on its verdicts; a parser regression
// would weaken every gate at once, so the edge cases they rely on are
// pinned here.

const { styleBlocks, styleBlock, templateOf, rule, allRules, declarations, declares } = require('./cssSource');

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

  test('templateOf returns the source before the first style block', () => {
    expect(templateOf(source)).toBe('<template><p class="x">hello</p></template>\n');
  });

  test('templateOf returns the whole source when there is no style block', () => {
    expect(templateOf('<template><p /></template>')).toBe('<template><p /></template>');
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

  test('rule never lets a modifier answer for its base (and vice versa)', () => {
    expect(rule(style, '.a--modifier')).toBe(' display: block; ');
    expect(rule(style, '.does-not-exist')).toBeNull();
  });

  test('allRules includes rules nested inside an at-rule', () => {
    const selectors = allRules(style).map((r) => r.selector);
    expect(selectors).toContain('.a, .b');
    expect(selectors).toContain('.nested');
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
});
