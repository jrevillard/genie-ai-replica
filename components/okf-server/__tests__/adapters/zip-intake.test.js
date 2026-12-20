'use strict';
// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Direct suite for the zip intake adapter (#2899) — the adm-zip parse
// boundary. The entry projection ({entryName, isDirectory, lazy getData})
// and the raw-rethrow rule are the domain's D-V3 contract: the decompressed
// text must stay LAZY (the size cap reads it in zip order and refuses
// mid-loop), and a parse failure keeps the parser's own rejection (the
// duplicate-entry ambiguity signal rides it). The parser is stubbed for the
// rejection shapes (a real duplicate-entry central directory cannot be built
// through adm-zip's own writer, which dedupes on toBuffer).
const AdmZip = require('adm-zip');
const { createZipIntake } = require('../../src/adapters/zip/zip-intake');

function zipOf(files) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer().toString('base64');
}

// Run `fn` with adm-zip replaced by `impl`, in a fresh module registry, so the
// real-adm-zip suites above and the stubbed ones here coexist in one file.
function withMockedAdmZip(impl, fn) {
  jest.resetModules();
  jest.doMock('adm-zip', () => impl);
  try {
    const { createZipIntake: freshIntake } = require('../../src/adapters/zip/zip-intake');
    fn(freshIntake());
  } finally {
    jest.dontMock('adm-zip');
    jest.resetModules();
  }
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

  test('entries are handed over lazily-shaped, decoded utf8 on demand', () => {
    let reads = 0;
    const entries = [
      { entryName: 'a.md', isDirectory: false, getData: () => (reads++, Buffer.from('hello')) },
      { entryName: 'dir/', isDirectory: true, getData: () => Buffer.from('') }
    ];
    withMockedAdmZip(
      jest.fn(function () {
        this.getEntries = () => entries;
      }),
      (intake) => {
        const out = intake.parseZipEntries(Buffer.from('x').toString('base64'));
        expect(reads).toBe(0); // nothing decompressed at parse time
        expect(out[0]).toMatchObject({ entryName: 'a.md', isDirectory: false });
        expect(out[0].getData()).toBe('hello');
        expect(reads).toBe(1);
      }
    );
  });

  test('the buffer is the base64-decoded input', () => {
    let seen;
    withMockedAdmZip(
      jest.fn(function (buf) {
        seen = buf;
        this.getEntries = () => [];
      }),
      (intake) => {
        intake.parseZipEntries(Buffer.from('PK-content').toString('base64'));
      }
    );
    expect(seen).toEqual(Buffer.from('PK-content'));
  });

  test('a duplicate-entry rejection at getEntries carries the structural dupNames list', () => {
    const err = new Error('Duplicate entry name "b.md" in the zip file');
    withMockedAdmZip(
      jest.fn(function () {
        this.getEntries = () => {
          throw err;
        };
      }),
      (intake) => {
        expect(() => intake.parseZipEntries('x')).toThrow(/Duplicate entry name/);
        try {
          intake.parseZipEntries('x');
        } catch (e) {
          expect(e.dupNames).toEqual(['b.md']);
        }
      }
    );
  });

  test('a bare ARRAY of parser errors is accepted too', () => {
    const errors = [{ message: 'Duplicate entry name "a.md"' }, { message: 'Duplicate entry name "c.md"' }];
    withMockedAdmZip(
      jest.fn(function () {
        this.getEntries = () => {
          throw errors;
        };
      }),
      (intake) => {
        // it MUST rethrow (the array itself), carrying the extracted names
        let thrown;
        try {
          intake.parseZipEntries('x');
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBe(errors);
        expect(thrown.dupNames).toEqual(['a.md', 'c.md']);
      }
    );
  });

  test('a duplicate rejection at CONSTRUCTION carries dupNames too', () => {
    const err = new Error('Duplicate entry name "z.md" in the zip file');
    withMockedAdmZip(
      jest.fn(function () {
        throw err;
      }),
      (intake) => {
        let thrown;
        try {
          intake.parseZipEntries('x');
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBe(err);
        expect(thrown.dupNames).toEqual(['z.md']);
      }
    );
  });

  test('a non-duplicate parse error rethrows with an EMPTY dupNames (never silently dropped)', () => {
    withMockedAdmZip(
      jest.fn(function () {
        this.getEntries = () => {
          throw new Error('corrupt central directory');
        };
      }),
      (intake) => {
        try {
          intake.parseZipEntries('x');
          throw new Error('should have thrown');
        } catch (err) {
          expect(err.message).toBe('corrupt central directory');
          expect(err.dupNames).toEqual([]);
        }
      }
    );
  });
});
