// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2201 — the CARRIER's repository IDS.
//
// The reach facts expose only a COUNT (the binding badge says "13
// repositories"); the RAGAS picker needs the IDS — to derive its default
// selection from the bound context, and to say "this repository is not in
// this context's carrier" on a row.
//
// The ids occur in THREE shapes, and the surface must answer all of them:
//   1. a CATALOGUE document — `resolved.repo_ids` (the flat contract the
//      server publishes) or `resolved.repos` (the rows it derives them from);
//   2. a SUITE's frozen snapshot — `repos` flat;
//   3. a context that resolves to nothing — no ids at all.

import evalContextSurfaceMixin from '@/mixins/evalContextSurfaceMixin';

const { contextCarrierIds } = evalContextSurfaceMixin.methods;

describe('evalContextSurfaceMixin.contextCarrierIds (#2201)', () => {
  it("reads the catalogue's carrier ids (resolved.repo_ids)", () => {
    expect(contextCarrierIds({ resolved: { repo_ids: ['r-a', 'r-b'] } })).toEqual(['r-a', 'r-b']);
  });

  it('falls back to the catalogue rows (resolved.repos) when the id list is absent', () => {
    // An OLDER catalogue document carries only the rows — the ids must
    // still be derivable, or the picker would show a context as having no
    // carrier at all.
    expect(contextCarrierIds({ resolved: { repos: [{ repo_id: 'r-a' }, { repo_id: 'r-b' }] } })).toEqual([
      'r-a',
      'r-b'
    ]);
  });

  it("reads a SUITE's frozen snapshot (repos flat)", () => {
    expect(contextCarrierIds({ repos: [{ repo_id: 'r-a' }, { repo_id: 'r-b' }] })).toEqual(['r-a', 'r-b']);
  });

  it('accepts a plain id in a rows list', () => {
    expect(contextCarrierIds({ resolved: { repos: ['r-a', 'r-b'] } })).toEqual(['r-a', 'r-b']);
  });

  it('drops the entries that carry no id, and the blanks', () => {
    expect(contextCarrierIds({ resolved: { repo_ids: ['r-a', null, '', undefined] } })).toEqual(['r-a']);
    expect(contextCarrierIds({ resolved: { repos: [{ repo_id: 'r-a' }, {}, { name: 'no id' }] } })).toEqual(['r-a']);
  });

  it('a context that resolves to nothing yields no ids', () => {
    expect(contextCarrierIds({})).toEqual([]);
    expect(contextCarrierIds(null)).toEqual([]);
    expect(contextCarrierIds({ resolved: {} })).toEqual([]);
  });
});
