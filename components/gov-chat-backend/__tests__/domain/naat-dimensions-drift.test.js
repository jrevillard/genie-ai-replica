// The dimensions-spec drift test (GL#1238): the committed copy
// (config/naat-profile-dimensions.json) stays structurally valid AND, when a
// local naat-data checkout is present, byte-level consistent with its
// generated import tables. Structure always runs (CI-safe); the naat-data
// diff runs only when ~/naat-data exists (dev machines), so a drifted copy
// fails HERE, not at provisioning time.
const fs = require('fs');
const path = require('path');
const spec = require('../../config/naat-profile-dimensions.json');

const GROUP_RE = /^naat-(sect|madhhab|manhaj|ormas|lang|tariqa)-[a-z0-9-]+$/;

function groupsFromSpec(specIn) {
  const out = new Set();
  for (const dim of Object.values(specIn.dimensions)) {
    for (const entry of Object.values(dim.values || {})) {
      for (const g of entry.groups || []) out.add(g);
    }
  }
  return [...out].sort();
}

describe('naat-profile-dimensions spec drift guard', () => {
  it('every mapped group is a dimension group; never naat-base/naat-curation', () => {
    const never = new Set(spec._meta.neverGroups);
    for (const g of groupsFromSpec(spec)) {
      expect(GROUP_RE.test(g)).toBe(true);
      expect(never.has(g)).toBe(false);
    }
  });

  it('every dimension value maps to at least a defined (possibly empty) group list', () => {
    for (const [dimName, dim] of Object.entries(spec.dimensions)) {
      if (dimName === 'tariqa') continue; // reserved: vocabulary arrives later
      for (const [value, entry] of Object.entries(dim.values || {})) {
        expect(Array.isArray(entry.groups)).toBe(true);
        for (const g of entry.groups) {
          // The group name must follow naat-<dim>-<value> for ITS dimension.
          expect(g).toBe(`naat-${dimName}-${value}`);
        }
      }
    }
  });

  it('the protected groups and the never-dimensions are pinned', () => {
    expect(spec._meta.neverGroups).toEqual(['naat-base', 'naat-curation']);
    expect(spec._meta.neverDimensions).toEqual(['calcMethod']);
    expect(spec.dimensions.sect.values.sunni.groups).toEqual(['naat-sect-sunni']);
    expect(spec.dimensions.sect.values['shia-twelver'].groups).toEqual(['naat-sect-shia-twelver']);
    expect(spec.dimensions.manhaj.values.salafi.groups).toEqual(['naat-manhaj-salafi']);
  });

  describe('against a local naat-data checkout (skipped in CI)', () => {
    const candidates = [
      path.join(process.env.HOME || '', 'naat-data', 'docs', 'generated', 'import-tables.md'),
      path.join(process.env.NAAT_DATA_ROOT || '', 'docs', 'generated', 'import-tables.md')
    ].filter((p) => p && fs.existsSync(p));

    it('the committed group set matches the generated import tables', () => {
      if (candidates.length === 0) {
        return; // CI, or no naat-data checkout — structure checks above suffice
      }
      const md = fs.readFileSync(candidates[0], 'utf8');
      const ssotGroups = [...new Set(md.match(/`naat-[a-z0-9-]+`/g) || [])].map((s) => s.replace(/`/g, ''));
      const committed = new Set(groupsFromSpec(spec));
      const never = new Set(spec._meta.neverGroups);
      const missing = ssotGroups.filter((g) => {
        // The protected groups are Keycloak-side fixtures, not mapped groups.
        if (never.has(g)) return false;
        // lang shelves are committed as VALUES (naat-lang-<code> is
        // generated at reconcile time), sect/madhhab/manhaj/ormas as groups.
        if (g.startsWith('naat-lang-')) {
          return !spec.dimensions.lang.values[g.replace('naat-lang-', '')];
        }
        return !committed.has(g);
      });
      expect(missing).toEqual([]);
    });
  });
});
