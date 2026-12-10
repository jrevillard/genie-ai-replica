'use strict';

/**
 * The front-matter parser must never execute code.
 *
 * CVE-2026-78847 (gray-matter, every published version, no upstream fix):
 * the parser is chosen from the TEXT right after the opening delimiter, so
 * a document that starts with "---js" selects the JavaScript engine, which
 * eval()s the front matter. The documents that reach the Studio come from
 * crawls, imports, uploads and pasted content — an attacker-controlled
 * document would run code in the steward's browser, with the admin session.
 *
 * stringify needs the barrier too: gray-matter PARSES a string content
 * before writing it, so the payload can travel in the BODY.
 */

const fs = require('fs');
const path = require('path');

const { safeMatter, safeStringify, declaredLanguage } = require('@/services/safeMatter');

const SRC_DIR = path.join(__dirname, '..', '..');

describe('safeMatter', () => {
  it('parses ordinary YAML front matter', () => {
    const parsed = safeMatter('---\ntitle: A concept\ntype: topic\n---\nThe body.\n');
    expect(parsed.data).toEqual({ title: 'A concept', type: 'topic' });
    expect(parsed.content.trim()).toBe('The body.');
  });

  it('parses a document with no front matter at all', () => {
    expect(safeMatter('Just a body, no delimiters.\n').data).toEqual({});
  });

  it('refuses a document that declares the JavaScript engine', () => {
    const attack = '---js\n{ this: global.__grayMatterPwned = true }\n---\nbody\n';
    expect(() => safeMatter(attack)).toThrow(/not allowed/);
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

  it('sees the language through a BOM and through a non-breaking space', () => {
    // gray-matter strips the BOM and trims the language line with the full
    // Unicode trim — the detection must mirror both, or the whitelist would
    // miss a declaration gray-matter does see.
    expect(() => safeMatter('﻿---js\n{}\n---\n')).toThrow(/not allowed/);
    expect(() => safeMatter('--- js\n{}\n---\n')).toThrow(/not allowed/);
  });

  it("does not populate gray-matter's parse cache (a cached parse would be replayed)", () => {
    const matter = require('gray-matter');
    const before = Object.keys(matter.cache || {}).length;
    safeMatter('---\ntitle: cached\n---\nbody\n');
    expect(Object.keys(matter.cache || {}).length).toBe(before);
  });
});

describe('safeStringify', () => {
  it('writes a document with its front matter', () => {
    const out = safeStringify('The body.\n', { title: 'A concept' });
    expect(out).toContain('title: A concept');
    expect(out).toContain('The body.');
  });

  it('never evaluates a string content: the body is written, never parsed', () => {
    // The payload travels in the BODY: gray-matter's stringify wrapper
    // parses a string content first. The wrapper hands over a pre-parsed
    // file object (#2008 finding 3), so no parse runs and the body is kept
    // verbatim.
    const attack = '---js\n{ this: global.__grayMatterPwned = true }\n---\nbody\n';
    const out = safeStringify(attack, { a: 1 });
    expect(out).toContain(attack);
    expect(global.__grayMatterPwned).toBeUndefined();
  });

  it('#2008 finding 3 — the body is written VERBATIM: its own front matter is not parsed and merged', () => {
    const out = safeStringify('---\nauthor: attacker\n---\nreal body', { title: 't' });
    expect(out).toBe('---\ntitle: t\n---\n---\nauthor: attacker\n---\nreal body\n');
  });

  it('nests an object as YAML, not as [object Object] (silent corruption of the index)', () => {
    // The bundled engine (js-yaml 3 safeDump) crashes on nested objects and the
    // store's saveFrontmatter swallowed the failure into a corrupted index
    // write. The serialized front matter must round-trip through safeMatter.
    const data = { title: 'T', provenance: { sources: ['a:b', 'c'] }, tags: ['x', 'y'] };
    const out = safeStringify('body', data);
    expect(out).not.toContain('[object Object]');
    expect(safeMatter(out).data).toEqual(data);
  });

  it.each([
    // yaml@1 wrote '2026-12-09' unquoted; gray-matter's js-yaml 3 reader then
    // turns it into a Date, so a later string compare failed and a re-save
    // wrote an ISO timestamp. The writer must quote what the reader would type.
    [{ at: '2026-12-09', flag: 'yes' }],
    // number-lookalikes go the same way: '1_000' must not read back as 1000.
    [{ version: '1_000', at: '2026-12-09', flag: 'yes' }]
  ])('the writer schema matches the reader: %j round-trips as the same strings', (data) => {
    expect(safeMatter(safeStringify('body', data)).data).toEqual(data);
  });

  it('#2008 finding 1 — a caller-supplied parsers/engines entry never wins over the safe ones', () => {
    // defaults() merges opts.parsers and opts.engines AFTER the base engines,
    // so without the delete + our-engines-last the caller would replace even
    // the YAML engine on an allowed document. `yml` is the alias that proves
    // the alias keys are covered too: allowed through the language gate, and
    // getEngine reads options.engines.yml BEFORE the yml→yaml alias.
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
    ['--- javascript \n{}\n---\n', 'javascript'],
    ['﻿---js\n{}\n---\n', 'js'],
    // #2033 — gray-matter's delimiter rule: a char from the delimiter right
    // after the opening one means it is NOT front matter ("----" = content).
    ['----\ntitle: x\n----\nbody line\n', ''],
    ['no front matter', ''],
    ['', '']
  ])('reads %j as %j', (content, expected) => {
    expect(declaredLanguage(content)).toBe(expected);
  });
});

describe('#2033 — the four-dash opening is content, not front matter', () => {
  it('parses a document opening with ---- the way gray-matter does (empty data, whole text as content)', () => {
    const matter = require('gray-matter');
    const doc = '----\ntitle: x\n----\nbody line\n';
    const wrapped = safeMatter(doc);
    const plain = matter(doc);
    expect(wrapped.data).toEqual(plain.data);
    expect(wrapped.content).toBe(plain.content);
  });
});

describe('the contract: gray-matter is reached through safeMatter only', () => {
  it('no module or component imports gray-matter directly', () => {
    // Parsing is the dangerous direction; serializing is not. Routing BOTH
    // through one module makes the rule crisp: a future service that
    // reaches for gray-matter directly would reopen CVE-2026-78847, and
    // this test fails the day it does.
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!/\.(js|vue)$/.test(entry.name)) continue;
        if (full.endsWith(path.join('services', 'safeMatter.js'))) continue;
        const source = fs.readFileSync(full, 'utf8');
        if (
          /from\s+['"]gray-matter['"]|require\(\s*['"]gray-matter['"]\s*\)|import\(\s*['"]gray-matter['"]/.test(source)
        ) {
          offenders.push(path.relative(SRC_DIR, full));
        }
      }
    };
    walk(SRC_DIR);
    expect(offenders).toEqual([]);
  });
});
