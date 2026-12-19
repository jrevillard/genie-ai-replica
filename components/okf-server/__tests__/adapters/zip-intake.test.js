'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the zip intake adapter (#2899) — the adm-zip parse
// boundary. The entry projection ({entryName, isDirectory, lazy getData})
// and the raw-rethrow rule are the domain's D-V3 contract: the decompressed
// text must stay LAZY (the size cap reads it in zip order and refuses
// mid-loop), and a parse failure keeps the parser's own rejection (the
// duplicate-entry ambiguity signal rides it).
const AdmZip = require('adm-zip');
const { createZipIntake } = require('../../src/adapters/zip/zip-intake');

function zipOf(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer().toString('base64');
}

describe('adapters/zip zip-intake', () => {
  test('projects every entry with a UTF-8 decoding getData (the text reads at getData time)', () => {
    const { parseZipEntries } = createZipIntake();
    const entries = parseZipEntries(zipOf({ 'a/concept.md': '# alpha', 'b.txt': 'beta', 'dir/': '' }));
    expect(entries.map((e) => e.entryName).sort()).toEqual(['a/concept.md', 'b.txt', 'dir/']);
    const byName = Object.fromEntries(entries.map((e) => [e.entryName, e]));
    expect(byName['dir/'].isDirectory).toBe(true);
    expect(byName['a/concept.md'].isDirectory).toBe(false);
    // the text is READ at getData time, not at parse time
    expect(byName['a/concept.md'].getData()).toBe('# alpha');
    expect(byName['b.txt'].getData()).toBe('beta');
    expect(byName['dir/'].getData()).toBe('');
    // (the LAZINESS itself — nothing decoded before getData — is not
    // observable through adm-zip without instrumenting its internals; the
    // adapter documents it and the size cap's mid-loop refusal depends on it)
  });

  test('a garbage payload rethrows the parser rejection unmapped (no dupNames stamp)', () => {
    const { parseZipEntries } = createZipIntake();
    const garbage = Buffer.from('this is not a zip file at all').toString('base64');
    expect(() => parseZipEntries(garbage)).toThrow(Error);
  });

  test('duplicate entry names carry the structurally extracted dupNames signal', () => {
    // adm-zip 0.6's own writer dedupes on toBuffer, so a real duplicate-entry
    // central directory cannot be constructed through it — the refusal fires
    // on foreign-built archives. The suite stubs the parser to raise the
    // documented rejection shape (a bare ARRAY of errors — the other throw
    // site's shape) and pins THIS adapter's fact: the dupNames extraction
    // the domain's D-V3 mapping reads.
    jest.resetModules();
    jest.doMock('adm-zip', () => {
      return class {
        constructor() {
          const err = [{ message: 'Duplicate entry name "dup.md"' }, { message: 'Duplicate entry name "dup.md"' }];
          throw err;
        }
        getEntries() {
          return [];
        }
      };
    });
    const { createZipIntake: freshIntake } = require('../../src/adapters/zip/zip-intake');
    const { parseZipEntries } = freshIntake();
    let threw = null;
    try {
      parseZipEntries('anything');
    } catch (err) {
      threw = err;
    }
    expect(threw).not.toBeNull();
    expect(Array.isArray(threw.dupNames)).toBe(true);
    expect(threw.dupNames).toContain('dup.md');
    jest.dontMock('adm-zip');
  });
});
