'use strict';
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
});
