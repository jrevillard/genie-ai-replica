// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// PURE unit tests for the OKF parser. No db-connection-service mock, no
// keycloak-auth-service mock — the parser imports neither.

const fs = require('fs');
const path = require('path');
const parserSvc = require('../src/host/composition').parserService;
const { parseConcept, ParseError, deriveTrustTier, conceptIdFromPath } = parserSvc;
const parser = { extractLinks: parserSvc.extractLinks, parseConcept: parserSvc.parseConcept };

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');

describe('parser-service — parseConcept', () => {
  describe('v0.2 concept', () => {
    let result;
    beforeAll(async () => {
      result = await parseConcept(fixture('concept-v02.md'), {
        repo_id: 'repo-1',
        path: '/concepts/test.md',
        bundle_version: '1.0.0'
      });
    });

    test('concept_id derived from path (strips .md + leading /)', () => {
      expect(result.concept_id).toBe('test'); // basename (folder prefixes are presentation)
      expect(result.repo_id).toBe('repo-1');
      expect(result.bundle_version).toBe('1.0.0');
    });

    test('full frontmatter preserved (incl. unknown keys)', () => {
      expect(result.frontmatter.type).toBe('Policy');
      expect(result.frontmatter.custom_unknown_field).toBe('preserved-value');
    });

    test('body stripped of frontmatter', () => {
      expect(result.body).not.toContain('custom_unknown_field');
      expect(result.body).toContain('# Test Concept');
    });

    test('v0.2 families extracted', () => {
      // W5.2: the authorial string passes through VERBATIM (no js-yaml Date artifact to re-spell).
      expect(result.generated).toEqual({ by: 'agent/llm', at: '2026-08-12T10:00:00Z' });
      expect(result.status).toBe('stable');
      expect(result.stale_after).toBe('2026-12-31');
      expect(result.sources).toEqual([{ resource: 'https://example.com/source-1', author: 'Example Org' }]);
    });

    test('trust_tier = human-reviewed (any human: actor)', () => {
      expect(result.trust_tier).toBe('human-reviewed');
    });

    test('links extracted with anchor text as label; images excluded', () => {
      const targets = result.links.map((l) => l.to_concept_id);
      expect(targets).toContain('related');
      expect(targets).toContain('deep');
      const related = result.links.find((l) => l.to_concept_id === 'related');
      expect(related.label).toBe('related concept');
      expect(targets).not.toContain('img/diagram');
    });
  });

  describe('legacy concept (v0.1 fallback)', () => {
    let result;
    beforeAll(async () => {
      result = await parseConcept(fixture('concept-legacy.md'), { repo_id: 'repo-1', path: 'legacy.md' });
    });

    test('timestamp → generated.at (legacy fallback)', () => {
      expect(result.generated).toEqual({ at: '2025-01-15T08:00:00Z' });
    });

    test('body # Citations → sources (legacy fallback)', () => {
      expect(result.sources).toEqual([
        { resource: 'https://example.com/citation-1' },
        { resource: 'https://example.com/citation-2' }
      ]);
    });

    test('trust_tier = unverified (no verified field)', () => {
      expect(result.trust_tier).toBe('unverified');
    });
  });

  describe('broken links', () => {
    let result;
    beforeAll(async () => {
      result = await parseConcept(fixture('concept-broken-links.md'), { repo_id: 'repo-1', path: 'broken.md' });
    });

    test('broken links are emitted (tolerated, not fatal)', () => {
      expect(result.links).toHaveLength(2);
      expect(result.links[0].to_concept_id).toBe('exist');
      expect(result.links[1].to_concept_id).toBe('target');
    });
  });

  describe('Attested Computation (opaque)', () => {
    let result;
    beforeAll(async () => {
      result = await parseConcept(fixture('concept-attested.md'), { repo_id: 'repo-1', path: 'attested.md' });
    });

    test('opaque fields preserved without interpretation', () => {
      expect(result.frontmatter.type).toBe('Attested Computation');
      expect(result.frontmatter.runtime).toBe('python:3.11');
      expect(result.frontmatter.parameters).toEqual({ model: 'granite-4.1' });
      expect(result.frontmatter.attester).toBe('sigstore');
    });
  });

  test('malformed frontmatter → ParseError', async () => {
    await expect(parseConcept(fixture('concept-malformed.md'), { repo_id: 'r', path: 'bad.md' })).rejects.toThrow(
      ParseError
    );
  });

  test('no frontmatter — plain concept, trust_tier unverified', async () => {
    const result = await parseConcept('Just a body, no frontmatter.', { repo_id: 'r', path: 'plain.md' });
    expect(result.body).toContain('Just a body');
    expect(result.trust_tier).toBe('unverified');
    expect(result.generated).toBeUndefined();
    expect(result.links).toEqual([]);
  });
});

describe('parser-service — deriveTrustTier', () => {
  // W2.1 (SPEC v0.3 §5.3, #3288): an event counts only when by AND at are
  // present and at parses — v0.2 bundles always carried {by, at} (ADR-okf-017
  // §3), so the fixtures below carry at; the at-less flip is pinned in
  // __tests__/domain/parser.test.js.
  test('unverified (no verified)', () => {
    expect(deriveTrustTier(undefined)).toBe('unverified');
    expect(deriveTrustTier([])).toBe('unverified');
  });
  test('machine-confirmed (all non-human actors)', () => {
    expect(
      deriveTrustTier([
        { by: 'agent/x', at: '2026-06-01' },
        { by: 'process:y', at: '2026-06-02' }
      ])
    ).toBe('machine-confirmed');
  });
  test('human-reviewed (any human: actor)', () => {
    expect(
      deriveTrustTier([
        { by: 'agent/x', at: '2026-06-01' },
        { by: 'human:alice', at: '2026-06-02' }
      ])
    ).toBe('human-reviewed');
  });
  test('bare object normalized to array', () => {
    expect(deriveTrustTier({ by: 'human:bob', at: '2026-06-01' })).toBe('human-reviewed');
  });
  test('malformed entry (no by) is IGNORED — with only it, unverified (W2.1: only current events count)', () => {
    expect(deriveTrustTier([{ notBy: 'x', at: '2026-06-01' }])).toBe('unverified');
  });
  test('null verified → unverified', () => {
    expect(deriveTrustTier(null)).toBe('unverified');
  });
});

describe('parser-service — conceptIdFromPath', () => {
  test('strips leading slash + .md', () => {
    expect(conceptIdFromPath('/a/b/concept.md')).toBe('concept');
  });
  test('strips leading ./', () => {
    expect(conceptIdFromPath('./nested/deep.md')).toBe('deep');
  });
  test('forces POSIX separators', () => {
    expect(conceptIdFromPath('a\\b\\c.md')).toBe('c');
  });
  test('no .md suffix left as-is (basename)', () => {
    expect(conceptIdFromPath('a/b')).toBe('b');
  });
  test('handles .// (leading slash after ./ strip)', () => {
    expect(conceptIdFromPath('.//foo.md')).toBe('foo');
  });
});

describe('parser-service — the W4.1 §6 resolution surface rides the shim (composition parity)', () => {
  // The live-smoke lesson (W3): composition injects the factory PRODUCT, not
  // the module — a helper the flat services consume must exist on the shim,
  // or it vanishes in the container while the unit suite stays green.
  const svc = require('../src/host/composition').parserService;
  test('resolvePathField + classifyPathValue + versionAllowsRootRetry + dirnamePosix are on the shim', () => {
    for (const k of ['resolvePathField', 'classifyPathValue', 'versionAllowsRootRetry', 'dirnamePosix']) {
      expect(typeof svc[k]).toBe('function');
    }
  });
  test('the shim helper answers §6 + §12.1 end-to-end', () => {
    expect(svc.resolvePathField('b.md', { containingDir: 'sub', declaredVersion: '0.2' })).toEqual({
      kind: 'relative',
      candidates: ['sub/b.md', 'b.md']
    });
    expect(svc.resolvePathField('https://x/y.md', {})).toEqual({ kind: 'external', candidates: [] });
    expect(svc.versionAllowsRootRetry('0.3')).toBe(false);
    expect(svc.dirnamePosix('sub/a.md')).toBe('sub');
  });
});

describe('LINK RESOLUTION (David 2026-09-05): self-loops dropped, wiki-links + relations parsed', () => {
  test('self-references are DROPPED (the 444/999 wikipedia self-loop defect)', () => {
    const body = 'See [Krakatoa](./1883-eruption-of-krakatoa.md) and [Sport](./sport-of-athletics.md).';
    const links = parser.extractLinks(body, '1883-eruption-of-krakatoa');
    expect(links).toEqual([{ to_concept_id: 'sport-of-athletics', label: 'Sport' }]);
  });

  test('wiki-style [[target.md|Label]] body links resolve', () => {
    const body =
      'Owned by [[entities/google_services.md|Google Inc.]] since [[entities/google_cloud.md|Google Cloud]].';
    const links = parser.extractLinks(body, 'alphabet_inc');
    expect(links).toEqual([
      { to_concept_id: 'google_services', label: 'Google Inc.' },
      { to_concept_id: 'google_cloud', label: 'Google Cloud' }
    ]);
  });

  test('parseConcept merges frontmatter relations (wiki strings) + links[] into the output', async () => {
    const md = [
      '---',
      'type: entity',
      'title: Alphabet Inc.',
      'links:',
      '  - target: ./timeline.md',
      '    label: History',
      'relations:',
      '  parent_of:',
      '    - "[[entities/google_services.md|google_services]]"',
      '---',
      '',
      '# Alphabet Inc.',
      '',
      'Body mentions [[entities/google_deepmind.md|DeepMind]].'
    ].join('\n');
    const parsed = await parser.parseConcept(md, { repo_id: 'r1', path: 'alphabet_inc.md' });
    const targets = parsed.links.map((l) => l.to_concept_id).sort();
    expect(targets).toEqual(['google_deepmind', 'google_services', 'timeline'].sort());
    const rel = parsed.links.find((l) => l.to_concept_id === 'google_services');
    expect(rel.label).toBe('google_services'); // wiki label, else the relation key
    const fmLink = parsed.links.find((l) => l.to_concept_id === 'timeline');
    expect(fmLink.label).toBe('History');
  });

  test('parseConcept drops a frontmatter link pointing at the concept ITSELF', async () => {
    const md = ['---', 'type: topic', 'title: Self', 'links:', '  - target: ./self.md', '---', '', '# Self'].join('\n');
    const parsed = await parser.parseConcept(md, { repo_id: 'r1', path: 'self.md' });
    expect(parsed.links).toEqual([]);
  });
});

describe('extractConceptLinks (#1856) — the ONE three-source composition, shared with the split', () => {
  it('composes body hyperlinks + wiki links + frontmatter links/relations exactly like parseConcept', async () => {
    const { extractConceptLinks } = require('../src/host/composition').parserService;
    const body = 'See [Funding](funding.md) and [[peers.md|Peers]].';
    const fm = { links: [{ target: './direct.md', label: 'Direct' }], relations: { related: '[[rel.md|Rel]]' } };
    const links = extractConceptLinks(body, fm, 'own');
    const ids = links.map((l) => l.to_concept_id);
    expect(ids).toContain('funding');
    expect(ids).toContain('peers');
    expect(ids).toContain('direct');
    expect(ids).toContain('rel');
    expect(ids.every((i) => i !== 'own')).toBe(true); // self-filtered
  });

  it('tolerates an absent frontmatter and an empty body (the split per-part calls)', () => {
    const { extractConceptLinks } = require('../src/host/composition').parserService;
    expect(extractConceptLinks('', null, 'own')).toEqual([]);
    expect(extractConceptLinks('plain text', {}, 'own')).toEqual([]);
  });
});

describe('W4.1 review round — the LEGACY shim surface carries the helpers too (W3 lesson)', () => {
  // services/parser-service.js is the proxy the flat services require; its
  // STATIC_VALUES must carry every name the composition shim carries, or the
  // helper vanishes on that surface while this suite stays green.
  const legacy = require('../services/parser-service');
  test('resolvePathField + classifyPathValue + versionAllowsRootRetry + dirnamePosix on the legacy proxy', () => {
    for (const k of ['resolvePathField', 'classifyPathValue', 'versionAllowsRootRetry', 'dirnamePosix']) {
      expect(typeof legacy[k]).toBe('function');
    }
  });
});
