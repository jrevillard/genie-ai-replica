// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// W4.1 (#3288, ADR okf-046 D1): the ONE §6 path-resolution helper. Pure —
// no I/O, no bundle knowledge; the caller picks the first candidate that
// exists in its inventory (flattened intake keeps basename identity).
const {
  classifyPathValue,
  resolvePathField,
  versionAllowsRootRetry,
  dirnamePosix
} = require('../../src/domain/repository/path-resolution');
const domainPath = require('../../src/domain/repository/path-resolution');

describe('path-resolution — classifyPathValue (SPEC §6 resolution rules 1-3)', () => {
  test('a URI scheme is external — never an in-bundle reference', () => {
    expect(classifyPathValue('https://example.org/x.md')).toEqual({
      kind: 'external',
      target: 'https://example.org/x.md'
    });
    expect(classifyPathValue('http://x/y.md')).toMatchObject({ kind: 'external' });
    expect(classifyPathValue('mailto:someone@example.org')).toMatchObject({ kind: 'external' });
    expect(classifyPathValue('ftp://host/file.md')).toMatchObject({ kind: 'external' });
  });

  test('a Windows drive-ish value is NOT a URI scheme (no FS-read implication)', () => {
    // RFC 3986 would read "c:" as a scheme; a bundle-internal string with a
    // drive letter is a path shape, not a URL. The classifier must not call
    // it external (external = never read from the local FS — the WRONG
    // verdict for a path).
    expect(classifyPathValue('C:\\data\\x.md')).toMatchObject({ kind: 'in-bundle' });
    expect(classifyPathValue('c:/data/x.md')).toMatchObject({ kind: 'in-bundle' });
  });

  test('leading / resolves from the bundle root', () => {
    expect(classifyPathValue('/tables/customers.md')).toEqual({
      kind: 'in-bundle',
      target: '/tables/customers.md',
      rawTarget: '/tables/customers.md'
    });
  });

  test('anything else is a relative (containing-dir) reference', () => {
    expect(classifyPathValue('./other.md')).toEqual({
      kind: 'in-bundle',
      target: './other.md',
      rawTarget: './other.md'
    });
    expect(classifyPathValue('b.md')).toEqual({ kind: 'in-bundle', target: 'b.md', rawTarget: 'b.md' });
    expect(classifyPathValue('sub/b.md')).toEqual({ kind: 'in-bundle', target: 'sub/b.md', rawTarget: 'sub/b.md' });
  });

  test('the fragment is stripped from the target (§6.1: the target, without a #fragment)', () => {
    expect(classifyPathValue('other.md#section')).toEqual({
      kind: 'in-bundle',
      target: 'other.md',
      rawTarget: 'other.md'
    });
    expect(classifyPathValue('/tables/customers.md#join-key')).toEqual({
      kind: 'in-bundle',
      target: '/tables/customers.md',
      rawTarget: '/tables/customers.md'
    });
    expect(classifyPathValue('#just-a-fragment').kind).toBe('invalid'); // a fragment-only reference names no path
  });

  test('percent-encoded references decode (§6 Identifiers: values are URI references)', () => {
    expect(classifyPathValue('my%20concept.md')).toEqual({
      kind: 'in-bundle',
      target: 'my concept.md',
      rawTarget: 'my%20concept.md'
    });
    expect(classifyPathValue('/a%20b/c.md')).toEqual({
      kind: 'in-bundle',
      target: '/a b/c.md',
      rawTarget: '/a%20b/c.md'
    });
  });

  test('a malformed escape does not throw — the raw value survives (broken links are tolerated, §6.1)', () => {
    expect(classifyPathValue('100%-off.md')).toEqual({
      kind: 'in-bundle',
      target: '100%-off.md',
      rawTarget: '100%-off.md'
    });
  });

  test('non-string and empty are invalid — callers skip them silently', () => {
    expect(classifyPathValue(null).kind).toBe('invalid');
    expect(classifyPathValue(undefined).kind).toBe('invalid');
    expect(classifyPathValue(42).kind).toBe('invalid');
    expect(classifyPathValue('').kind).toBe('invalid');
  });
});

describe('path-resolution — versionAllowsRootRetry (SPEC §12.1 gate)', () => {
  test('no declared version ⇒ the §12.1 fallback applies', () => {
    expect(versionAllowsRootRetry(null)).toBe(true);
    expect(versionAllowsRootRetry(undefined)).toBe(true);
    expect(versionAllowsRootRetry('')).toBe(true);
  });

  test('declared 0.2 or earlier ⇒ fallback applies', () => {
    expect(versionAllowsRootRetry('0.2')).toBe(true);
    expect(versionAllowsRootRetry('0.1')).toBe(true);
    expect(versionAllowsRootRetry('0.0')).toBe(true);
    expect(versionAllowsRootRetry(0.2)).toBe(true);
    expect(versionAllowsRootRetry('0.2.1')).toBe(true); // a patch of the v0.2 line is still 0.2-or-earlier
    expect(versionAllowsRootRetry('0.3.1')).toBe(false);
  });

  test('declared 0.3+ ⇒ NO fallback (the §6 relative rule is the only reading)', () => {
    expect(versionAllowsRootRetry('0.3')).toBe(false);
    expect(versionAllowsRootRetry('1.0')).toBe(false);
    expect(versionAllowsRootRetry('2.11')).toBe(false);
  });

  test('a garbage declared version is UNKNOWN — best-effort consumption (§12) but no fallback', () => {
    expect(versionAllowsRootRetry('v3')).toBe(false);
    expect(versionAllowsRootRetry('abc')).toBe(false);
    expect(versionAllowsRootRetry('0')).toBe(false);
  });

  test('string comparison never leaks: 0.10 is NOT ≤ 0.2 as a string but IS as a version', () => {
    expect(versionAllowsRootRetry('0.10')).toBe(false);
    expect(versionAllowsRootRetry('0.3')).toBe(false);
    expect(versionAllowsRootRetry('0.2')).toBe(true);
  });
});

describe('path-resolution — resolvePathField (candidates; the caller picks the first that exists)', () => {
  test('external values carry no candidates and no FS-read implication', () => {
    expect(resolvePathField('https://example.org/x.md', { containingDir: 'sub' })).toEqual({
      kind: 'external',
      candidates: []
    });
  });

  test('a root-joined value yields the root candidate only', () => {
    expect(resolvePathField('/tables/customers.md', { containingDir: 'sub' })).toEqual({
      kind: 'root',
      candidates: ['tables/customers.md']
    });
  });

  test('a relative value joins the containing dir (§6 rule 3); an ABSENT version earns the §12.1 root fallback', () => {
    // Absent declaredVersion = the bundle declares no version — §12.1's
    // fallback applies, so the root candidate trails the dir join.
    expect(resolvePathField('b.md', { containingDir: 'sub' })).toEqual({
      kind: 'relative',
      candidates: ['sub/b.md', 'b.md']
    });
    expect(resolvePathField('./b.md', { containingDir: 'sub/deeper' })).toEqual({
      kind: 'relative',
      candidates: ['sub/deeper/b.md', 'b.md']
    });
  });

  test('a relative value from the bundle root is its own candidate (deduped)', () => {
    expect(resolvePathField('b.md', { containingDir: '' })).toEqual({ kind: 'relative', candidates: ['b.md'] });
  });

  test('§12.1: on a legacy version the bundle root is the FALLBACK candidate after the dir join', () => {
    expect(resolvePathField('b.md', { containingDir: 'sub', declaredVersion: '0.2' })).toEqual({
      kind: 'relative',
      candidates: ['sub/b.md', 'b.md']
    });
    expect(resolvePathField('b.md', { containingDir: 'sub', declaredVersion: undefined })).toEqual({
      kind: 'relative',
      candidates: ['sub/b.md', 'b.md']
    });
  });

  test('§6.2: on a declared 0.3 bundle there is NO root fallback', () => {
    expect(resolvePathField('b.md', { containingDir: 'sub', declaredVersion: '0.3' })).toEqual({
      kind: 'relative',
      candidates: ['sub/b.md']
    });
  });

  test('../ climbs within the bundle and never above the root', () => {
    expect(resolvePathField('../shared/x.md', { containingDir: 'sub/deep', declaredVersion: '0.3' })).toEqual({
      kind: 'relative',
      candidates: ['sub/shared/x.md']
    });
    expect(resolvePathField('../../x.md', { containingDir: 'sub', declaredVersion: '0.3' })).toEqual({
      kind: 'relative',
      candidates: ['x.md']
    });
  });

  test('invalid values are invalid — no candidates, no throw', () => {
    expect(resolvePathField(null, { containingDir: 'sub' })).toEqual({ kind: 'invalid', candidates: [] });
    expect(resolvePathField('', {})).toEqual({ kind: 'invalid', candidates: [] });
  });
});

describe('path-resolution — separator + candidate spellings (review round)', () => {
  test('a Windows-shaped containingDir normalizes (one authority, two helpers agree)', () => {
    expect(resolvePathField('b.md', { containingDir: 'sub\\deep', declaredVersion: '0.3' })).toEqual({
      kind: 'relative',
      candidates: ['sub/deep/b.md']
    });
  });

  test('candidates carry the RAW spelling after the decoded one (a literal percent-named file still matches)', () => {
    expect(resolvePathField('my%20concept.md', { containingDir: 'sub', declaredVersion: '0.3' })).toEqual({
      kind: 'relative',
      candidates: ['sub/my concept.md', 'sub/my%20concept.md']
    });
    expect(resolvePathField('/a%20b/c.md', { declaredVersion: '0.3' })).toEqual({
      kind: 'root',
      candidates: ['a b/c.md', 'a%20b/c.md']
    });
  });

  test('a fragment-only value resolves nothing (no directory candidate)', () => {
    expect(resolvePathField('#intro', { containingDir: 'sub' })).toEqual({ kind: 'invalid', candidates: [] });
  });
});

describe('path-resolution — dirnamePosix (the per-concept dir derived from the stored path)', () => {
  test('root files have an empty dir', () => {
    expect(dirnamePosix('index.md')).toBe('');
    expect(dirnamePosix('a.md')).toBe('');
  });

  test('subdirectory files carry their directory', () => {
    expect(dirnamePosix('sub/a.md')).toBe('sub');
    expect(dirnamePosix('sub/deep/b.md')).toBe('sub/deep');
  });

  test('windows separators and leading ./ normalize', () => {
    expect(dirnamePosix('sub\\a.md')).toBe('sub');
    expect(dirnamePosix('./sub/a.md')).toBe('sub');
  });
});

describe('W5.3 supersededByCandidates (SPEC §5.4/§6.2 via ADR okf-046, #3288)', () => {
  test('an in-bundle relative path yields the candidate concept ids, dir-join first', () => {
    const r = domainPath.supersededByCandidates('replacements/new-name.md', {
      containingDir: 'concepts',
      declaredVersion: '0.3'
    });
    expect(r.kind).toBe('candidates');
    expect(r.ids).toEqual(['new-name']);
  });

  test('a bare sibling name resolves from the containing dir', () => {
    const r = domainPath.supersededByCandidates('new-name.md', { containingDir: 'sub/deep', declaredVersion: '0.3' });
    expect(r.kind).toBe('candidates');
    expect(r.ids).toEqual(['new-name']);
  });

  test('an external URL is kind external — never a concept id', () => {
    const r = domainPath.supersededByCandidates('https://example.org/new.md', {
      containingDir: '',
      declaredVersion: '0.3'
    });
    expect(r.kind).toBe('external');
    expect(r.ids).toEqual([]);
  });

  test('a fragment-only value is invalid', () => {
    expect(domainPath.supersededByCandidates('#top', { containingDir: '', declaredVersion: '0.3' }).kind).toBe(
      'invalid'
    );
  });

  test('a non-string or empty value is invalid (§5.4: ONE path)', () => {
    expect(domainPath.supersededByCandidates(42, { containingDir: '', declaredVersion: '0.3' }).kind).toBe('invalid');
    expect(domainPath.supersededByCandidates('', { containingDir: '', declaredVersion: '0.3' }).kind).toBe('invalid');
  });

  test('percent-escapes decode before the id is derived (§6.1) — decoded first, raw spelling second', () => {
    const r = domainPath.supersededByCandidates('Report%202.md', { containingDir: '', declaredVersion: '0.3' });
    expect(r.kind).toBe('candidates');
    // both candidate spellings ride as candidate ids — the caller's bundle
    // check decides which (if either) names a stored concept row
    expect(r.ids).toEqual(['Report 2', 'Report%202']);
  });

  test('a 0.2-declared bundle keeps the §12.1 root-retry candidates', () => {
    const r = domainPath.supersededByCandidates('old-name.md', { containingDir: 'sub', declaredVersion: '0.2' });
    expect(r.kind).toBe('candidates');
    expect(r.ids[0]).toBe('old-name'); // dir-join first: sub/old-name → 'old-name' (basename identity)
  });
});
