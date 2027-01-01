// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The front-matter parser must never execute code.
//
// CVE-2026-78847 (gray-matter, every published version, no upstream fix):
// the parser is chosen from the TEXT right after the opening delimiter, so
// a document that starts with "---js" selects the JavaScript engine, which
// eval()s the front matter. The documents parsed here come from crawls,
// imports and uploads — an attacker-controlled document would run code in
// this container.

const fs = require('fs');
const path = require('path');

const matter = require('gray-matter');
const { safeMatter, stringify, declaredLanguage } = require('../src/adapters/frontmatter/safe-frontmatter');

const COMPONENT_DIR = path.join(__dirname, '..');
// Every import form gray-matter can be reached through: require, static
// import, dynamic import — single or double quotes.
const DIRECT_IMPORT =
  /(require\(\s*['"]gray-matter['"]\s*\))|(from\s+['"]gray-matter['"])|(import\(\s*['"]gray-matter['"])/;

describe('safeMatter', () => {
  it('parses ordinary YAML front matter', () => {
    const parsed = safeMatter('---\ntitle: A concept\ntype: topic\n---\nThe body.\n');
    expect(parsed.data).toEqual({ title: 'A concept', type: 'topic' });
    expect(parsed.content.trim()).toBe('The body.');
  });

  it('parses a document with no front matter at all', () => {
    const parsed = safeMatter('Just a body, no delimiters.\n');
    expect(parsed.data).toEqual({});
  });

  it('refuses a document that declares the JavaScript engine', () => {
    const attack = '---js\n{ this: global.__grayMatterPwned = true }\n---\nbody\n';
    expect(() => safeMatter(attack)).toThrow(/not allowed/);
    // The payload must not have run.
    expect(global.__grayMatterPwned).toBeUndefined();
  });

  it('refuses every spelling of the JavaScript engine', () => {
    for (const language of ['js', 'javascript', 'JS', 'JavaScript']) {
      expect(() => safeMatter(`---${language}\n{}\n---\n`)).toThrow(/not allowed/);
    }
  });

  it('refuses the CoffeeScript engine too (it compiles code as well)', () => {
    expect(() => safeMatter('---coffee\nx = 1\n---\n')).toThrow(/not allowed/);
  });

  it('keeps the second barrier: the code-executing engines are unregistered', () => {
    // Even without the language check, gray-matter's own dispatch must
    // throw instead of evaluating — that is the backstop for a path that
    // reaches the library directly.
    const attack = '---js\n{ this: global.__grayMatterPwned = true }\n---\nbody\n';
    expect(() => matter(attack, { engines: { javascript: false, coffee: false } })).toThrow();
    expect(global.__grayMatterPwned).toBeUndefined();
  });

  it('sees the language through a BOM and through a non-breaking space', () => {
    // gray-matter strips the BOM and trims the language line with the full
    // Unicode trim — the detection must mirror both, or the whitelist would
    // miss a declaration gray-matter does see.
    expect(() => safeMatter('\uFEFF---js\n{}\n---\n')).toThrow(/not allowed/);
    expect(() => safeMatter('--- js\n{}\n---\n')).toThrow(/not allowed/);
  });

  it("does not populate gray-matter's parse cache (a cached parse would be replayed)", () => {
    const before = Object.keys(matter.cache || {}).length;
    safeMatter('---\ntitle: cached\n---\nbody\n');
    expect(Object.keys(matter.cache || {}).length).toBe(before);
  });
});

describe('stringify', () => {
  it('writes a document with its front matter', () => {
    const out = stringify('The body.\n', { title: 'A concept' });
    expect(out).toContain('title: A concept');
    expect(out).toContain('The body.');
  });

  it('never evaluates a string content: the body is written, never parsed', () => {
    // gray-matter PARSES a string content before writing it (index.js:161),
    // so the payload can travel in the BODY: the whitelist of safeMatter
    // does not apply to this path. The wrapper hands over a pre-parsed file
    // object (#2008 finding 3), so no parse runs at all and the body is
    // kept verbatim.
    const attack = '---js\n{ this: global.__grayMatterPwned = true }\n---\nbody\n';
    const out = stringify(attack, { a: 1 });
    expect(out).toContain(attack);
    expect(global.__grayMatterPwned).toBeUndefined();
  });

  it('#2008 finding 3 — the body is written VERBATIM: its own front matter is not parsed and merged', () => {
    const out = stringify('---\nauthor: attacker\n---\nreal body', { title: 't' });
    expect(out).toBe('---\ntitle: t\n---\n---\nauthor: attacker\n---\nreal body\n');
  });

  it('#2008 finding 1 — a caller-supplied parsers/engines entry never wins over the safe ones', () => {
    // defaults() merges opts.parsers and opts.engines AFTER the base engines
    // (Object.assign({}, engines, opts.parsers, opts.engines)), so without the
    // delete + our-engines-last the caller would replace even the YAML engine
    // on an allowed document. `js` alone cannot prove this: getEngine only
    // consults it when the document declares `js`, which the language gate
    // refuses first. `yml` is the alias that does prove it: allowed through
    // the language gate, and getEngine reads options.engines.yml BEFORE the
    // yml→yaml alias.
    const pwn = jest.fn(() => ({ pwned: true }));
    for (const [doc, opts] of [
      ['---yaml\nk: v\n---\nbody', { engines: { yaml: pwn } }],
      ['---yaml\nk: v\n---\nbody', { parsers: { yaml: pwn } }],
      ['---yml\nk: v\n---\nbody', { engines: { yml: pwn } }],
      ['---yml\nk: v\n---\nbody', { parsers: { yml: pwn } }]
    ]) {
      expect(safeMatter(doc, opts).data).toEqual({ k: 'v' });
    }
    expect(pwn).not.toHaveBeenCalled();
  });
});

describe('declaredLanguage', () => {
  it.each([
    ['---\ntitle: x\n---\n', ''],
    ['---js\n{}\n---\n', 'js'],
    ['\uFEFF---js\n{}\n---\n', 'js'],
    ['--- javascript \n{}\n---\n', 'javascript'],
    // #2033 \u2014 gray-matter's delimiter rule: a char from the delimiter right
    // after the opening one means it is NOT front matter ("----" = content).
    ['----\ntitle: x\n----\nbody line\n', ''],
    ['no front matter', ''],
    ['', '']
  ])('reads %j as %j', (content, expected) => {
    expect(declaredLanguage(content)).toBe(expected);
  });
});

describe('#2033 \u2014 the four-dash opening is content, not front matter', () => {
  it('parses a document opening with ---- the way gray-matter does (empty data, whole text as content)', () => {
    const doc = '----\ntitle: x\n----\nbody line\n';
    const wrapped = safeMatter(doc);
    const plain = matter(doc);
    expect(wrapped.data).toEqual(plain.data);
    expect(wrapped.content).toBe(plain.content);
  });
});

describe('the contract: gray-matter is reached through safe-frontmatter only', () => {
  it('no module of the component requires gray-matter directly', () => {
    // Parsing is the dangerous direction; serializing is not. Routing
    // BOTH through one module makes the rule crisp and checkable: a
    // future service that reaches for gray-matter directly would reopen
    // CVE-2026-78847, and this test fails the day it does.
    //
    // The whole component is walked — a require in controllers/, routes/,
    // scripts/, validators/, middleware/, db/ or index.js would reopen it
    // just as much as one in services/ — and every import FORM is caught
    // (require, static import, dynamic import, single or double quotes).
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith('.js')) continue;
        if (full.endsWith(path.join('src', 'adapters', 'frontmatter', 'safe-frontmatter.js'))) continue;
        // The W5.2 corpus-audit script deliberately runs the LEGACY engine
        // beside the new one — that comparison IS its purpose. It carries the
        // adapter's barrier 2 itself (the code-executing engines are
        // disabled at its gray-matter call) and refuses every non-yaml/yml
        // language in its extractor (barrier 1), so a `---js` corpus
        // document can never eval in its process.
        if (full.endsWith(path.join('scripts', 'audit-yaml11-12.js'))) continue;
        if (DIRECT_IMPORT.test(fs.readFileSync(full, 'utf8'))) {
          offenders.push(path.relative(COMPONENT_DIR, full));
        }
      }
    };
    walk(COMPONENT_DIR);
    // #2008 finding 2 — the in-container smoke harness (docker cp'd into the
    // okf-server image and run there) parsed bundles with gray-matter
    // directly, outside this guard's scope. It lives in the repo tree too,
    // so the same walk covers it.
    walk(path.join(COMPONENT_DIR, '..', '..', 'data', 'okf', 'smoke-test'));
    expect(offenders).toEqual([]);
  });
});

// W5.2 (SPEC §4, ADR okf-046 G9): the YAML engine is 1.2 CORE (js-yaml 4).
// The spec names the core schema explicitly; the legacy gray-matter engine
// (js-yaml 3 safeLoad) coerced YAML-1.1 forms a v0.3 document must not change
// meaning on: dates became Date artifacts, sexagesimals became numbers. The
// engine here loads with CORE_SCHEMA and dumps with the DEFAULT_SCHEMA's
// quoting (a string a 1.1 consumer could misread dumps QUOTED — §4 SHOULD).
describe('W5.2 — YAML 1.2 core engine (SPEC §4)', () => {
  describe('load (CORE_SCHEMA)', () => {
    it('a date is a STRING — the 1.1 Date artifact is gone', () => {
      expect(safeMatter('---\nstale_after: 2026-01-02\n---\nb').data.stale_after).toBe('2026-01-02');
      expect(safeMatter('---\nat: 2026-01-02T10:00:00Z\n---\nb').data.at).toBe('2026-01-02T10:00:00Z');
    });

    it('yes/no/on/off/y/n stay strings (already true under the legacy safe schema)', () => {
      for (const v of ['yes', 'no', 'on', 'off', 'y', 'n']) {
        expect(safeMatter(`---\nk: ${v}\n---\nb`).data.k).toBe(v);
      }
    });

    it('true/false/null are still their 1.2 core types', () => {
      const d = safeMatter('---\na: true\nb: false\nc: null\nd: ~\n---\nb').data;
      expect(d).toEqual({ a: true, b: false, c: null, d: null });
    });

    it('numbers coerce per 1.2 core: decimal, 0o octal, 0x hex; sexagesimal is a string now', () => {
      const d = safeMatter('---\na: 12\nb: 12.5\nc: 0o17\nd: 0x1F\ne: 1:30\n---\nb').data;
      expect(d).toEqual({ a: 12, b: 12.5, c: 15, d: 31, e: '1:30' });
    });

    it('duplicate keys are REJECTED (§4: producers MUST NOT write them; consumers MAY reject)', () => {
      expect(() => safeMatter('---\ntitle: a\ntitle: b\n---\nbody\n')).toThrow(/duplicated mapping key/);
    });
  });

  describe('dump (DEFAULT_SCHEMA quoting — a scalar-looking string dumps QUOTED)', () => {
    it('date-looking strings are quoted so a 1.1 consumer cannot coerce them', () => {
      const out = stringify('body', { at: '2026-01-02', until: '2026-01-02T10:00:00Z' });
      expect(out).toContain("'2026-01-02'");
      expect(out).toContain("'2026-01-02T10:00:00Z'");
    });

    it('boolean- and number-looking strings are quoted', () => {
      const out = stringify('body', { a: 'yes', b: 'true', c: '12', d: '12.5' });
      expect(out).toContain("'yes'");
      expect(out).toContain("'true'");
      expect(out).toContain("'12'");
      expect(out).toContain("'12.5'");
    });

    it('actual booleans, numbers and null keep their types through dump', () => {
      const out = stringify('body', { t: true, n: 42, f: 1.5, x: null });
      expect(out).toContain('t: true');
      expect(out).toContain('f: 1.5');
      expect(out).toContain('x: null');
      // js-yaml quotes a key spelled `n` (a 1.1 bool spelling) defensively —
      // the KEY spelling is presentation; the VALUE must still be a number.
      expect(safeMatter(out).data).toEqual({ t: true, n: 42, f: 1.5, x: null });
    });
  });

  describe('round-trip: parse(stringify(x)) ≡ x', () => {
    it.each([
      ['plain strings', { title: 'A concept', type: 'topic' }],
      ['scalar-looking strings', { a: 'yes', b: '2026-01-02', c: '12', d: 'null', e: '1:30' }],
      ['typed values', { n: 42, f: 1.5, t: true, x: null }],
      [
        'nested shapes',
        { generated: { at: '2026-01-02', by: 'agent/x' }, verified: [{ by: 'h/y', at: '2026-01-03' }] }
      ],
      ['unicode + punctuation', { title: 'Résumé — 服务 · "quoted" · tab\tsep' }],
      ['empty values', { e1: '', e2: null }]
    ])('%s round-trips identically', (_name, fm) => {
      const doc = stringify('body', fm);
      expect(safeMatter(doc).data).toEqual(fm);
    });

    it('arrays of strings round-trip', () => {
      const fm = { topic: ['a', 'b', 'c'], forbidden: ['no'] };
      expect(safeMatter(stringify('body', fm)).data).toEqual(fm);
    });
  });
});
