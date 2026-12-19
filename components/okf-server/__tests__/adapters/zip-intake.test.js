'use strict';
<<<<<<< HEAD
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
=======
// The zip intake adapter: the parse boundary. Entries reach the domain as
// { entryName, isDirectory, getData } with LAZY text; a duplicate-entry
// rejection carries the structural dupNames extraction (both error shapes),
// and everything rethrows - the domain maps it onto its vocabulary.
const AdmZip = require('adm-zip');
const { createZipIntake } = require('../../src/adapters/zip/zip-intake');

// The factory may only capture variables prefixed mock*.
const mockState = { entries: [], getEntriesError: null };
jest.mock('adm-zip', () =>
  jest.fn(function (buf) {
    this.buf = buf;
    this.getEntries = () => {
      if (mockState.getEntriesError) throw mockState.getEntriesError;
      return mockState.entries;
    };
  })
);

beforeEach(() => {
  mockState.entries = [];
  mockState.getEntriesError = null;
  AdmZip.mockClear();
});

test('entries are handed over lazily-shaped, decoded utf8 on demand', () => {
  let reads = 0;
  mockState.entries = [
    { entryName: 'a.md', isDirectory: false, getData: () => (reads++, Buffer.from('hello')) },
    { entryName: 'dir/', isDirectory: true, getData: () => Buffer.from('') }
  ];
  const intake = createZipIntake();
  const entries = intake.parseZipEntries(Buffer.from('x').toString('base64'));
  expect(reads).toBe(0); // nothing decompressed at parse time
  expect(entries[0]).toMatchObject({ entryName: 'a.md', isDirectory: false });
  expect(entries[0].getData()).toBe('hello');
  expect(reads).toBe(1);
});

test('the buffer is the base64-decoded input', () => {
  const intake = createZipIntake();
  intake.parseZipEntries(Buffer.from('PK-content').toString('base64'));
  expect(AdmZip.mock.instances[0].buf).toEqual(Buffer.from('PK-content'));
});

test('a duplicate-entry rejection at getEntries carries the structural dupNames list', () => {
  mockState.getEntriesError = new Error('Duplicate entry name "b.md" in the zip file');
  const intake = createZipIntake();
  expect(() => intake.parseZipEntries('x')).toThrow(/Duplicate entry name/);
  try {
    intake.parseZipEntries('x');
  } catch (err) {
    expect(err.dupNames).toEqual(['b.md']);
  }
});

test('a bare ARRAY of parser errors is accepted too', () => {
  const errors = [{ message: 'Duplicate entry name "a.md"' }, { message: 'Duplicate entry name "c.md"' }];
  mockState.getEntriesError = errors;
  const intake = createZipIntake();
  // it MUST rethrow (the array itself), carrying the extracted names
  let thrown;
  try {
    intake.parseZipEntries('x');
  } catch (err) {
    thrown = err;
  }
  expect(thrown).toBe(errors);
  expect(thrown.dupNames).toEqual(['a.md', 'c.md']);
});

test('a duplicate rejection at CONSTRUCTION carries dupNames too', () => {
  const fn = require('adm-zip');
  const orig = fn.getMockImplementation();
  const err = new Error('Duplicate entry name "z.md" in the zip file');
  fn.mockImplementationOnce(() => {
    throw err;
  });
  try {
    const intake = createZipIntake();
    let thrown;
    try {
      intake.parseZipEntries('x');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(err);
    expect(thrown.dupNames).toEqual(['z.md']);
  } finally {
    fn.mockImplementation(orig);
  }
});

test('a non-duplicate parse error rethrows with an EMPTY dupNames (never silently dropped)', () => {
  mockState.getEntriesError = new Error('corrupt central directory');
  const intake = createZipIntake();
  try {
    intake.parseZipEntries('x');
    throw new Error('should have thrown');
  } catch (err) {
    expect(err.message).toBe('corrupt central directory');
    expect(err.dupNames).toEqual([]);
  }
>>>>>>> origin/main
});
