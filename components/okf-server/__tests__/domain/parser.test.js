// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// Giant wave L20 (#2711) — the DIRECT seam suite for the OKF concept
// parser's domain factory (src/domain/repository/parser.js). The 235-test
// legacy parity suite drives the shim and owns the behavior depth; this
// suite pins the SEAM: the module-level pure identity surface, the
// injected world (md/safeMatter/DateTime/withSpan/logger/recordOp), and
// the ParseError identity rule. (The recordOp swallow-on-error contract
// lives in the SHIM's recordOp composition — covered there, not here: the
// domain propagates a throwing recordOp by design.)

const domainParser = require('../../src/domain/repository/parser');
const { createMarkdownIt } = require('../../src/adapters/markdown/markdown-it');
const { safeMatter } = require('../../src/adapters/frontmatter/safe-frontmatter');
const { DateTime } = require('luxon');

function make(over = {}) {
  const calls = { ops: [], spans: [], logs: [] };
  const recordOp = over.recordOp || ((status) => calls.ops.push(status));
  const deps = {
    md: over.md || createMarkdownIt(),
    safeMatter: over.safeMatter !== undefined ? over.safeMatter : safeMatter,
    DateTime,
    withSpan: async (name, fn) => {
      calls.spans.push(name);
      return fn({ setAttribute: jest.fn() });
    },
    logger: { info: jest.fn((...a) => calls.logs.push(a)), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    recordOp,
    ...(over.deps || {})
  };
  return { svc: domainParser.createOkfParser(deps), calls, deps, recordOp };
}

const MD = [
  '---',
  'concept_id: demo-concept',
  'title: Demo',
  'verified:',
  '  - by: human:alice',
  '    at: 2026-06-02',
  '---',
  '',
  '# Demo',
  '',
  'See [[other-concept.md|the other one]].',
  '',
  '# Citations',
  '',
  '- Source: example.md'
].join('\n');

describe('parser domain factory (L20 seam)', () => {
  test('pins the module-level pure identity surface (the shim re-exports the SAME objects)', () => {
    expect(typeof domainParser.createOkfParser).toBe('function');
    for (const k of [
      'ParseError',
      'deriveTrustTier',
      'conceptIdFromPath',
      'extractCitationsFromBody',
      'extractWikiLinks',
      'resolvePathField',
      'classifyPathValue',
      'versionAllowsRootRetry',
      'dirnamePosix'
    ]) {
      expect(domainParser[k]).toBeDefined();
    }
    expect(typeof domainParser.deriveTrustTier).toBe('function');
    expect(typeof domainParser.conceptIdFromPath).toBe('function');
    // ParseError is a class — identity-comparable through the shim
    const err = new domainParser.ParseError('PARSE_ERROR', 'bad', 400);
    expect(err).toBeInstanceOf(domainParser.ParseError);
    expect(err.code).toBe('PARSE_ERROR');
    expect(err.status).toBe(400);
  });

  test('the factory surface: the world-facing trio resolves', () => {
    const { svc } = make();
    for (const k of ['parseConcept', 'extractConceptLinks', 'extractLinks', 'normalizeFrontmatter']) {
      expect(typeof svc[k]).toBe('function');
    }
  });

  test('parseConcept end-to-end over the real adapter pieces: v0.2 families, links, citations, trust_tier', async () => {
    const { svc, calls } = make();
    const parsed = await svc.parseConcept(MD, { repo_id: 'r1', path: 'demo-concept.md' });
    expect(parsed.concept_id).toBe('demo-concept');
    expect(parsed.frontmatter.title).toBe('Demo');
    expect(parsed.trust_tier).toBe('human-reviewed'); // human:alice — top-level on the result
    expect(parsed.links.some((l) => l.to_concept_id === 'other-concept')).toBe(true); // the wiki link
    expect(parsed.sources.length).toBe(1); // the citations block
    expect(calls.spans).toContain('okf.parse.concept'); // withSpan rode the injected seam
    expect(calls.ops).toEqual(['success']); // the MELT counter seam fired
  });

  test('malformed frontmatter raises the identity ParseError through the injected world', async () => {
    const { svc } = make();
    await expect(svc.parseConcept('---\nnot: [closed\n---\nbody', { repo_id: 'r1', path: 'x.md' })).rejects.toThrow(
      domainParser.ParseError
    );
    const m2 = make();
    await expect(
      m2.svc.parseConcept('---\nnot: [closed\n---\nbody', { repo_id: 'r1', path: 'x.md' })
    ).rejects.toMatchObject({
      code: 'PARSE_ERROR',
      status: 400
    });
  });

  test('extractLinks rides the injected md instance (the adapter zero-config contract)', () => {
    const { svc } = make();
    const links = svc.extractLinks('Read [the doc](doc.md) and [skip](https://x).', 'self');
    expect(links.length).toBeGreaterThan(0);
    expect(links[0].to_concept_id).toBe('doc'); // the md link normalizes to the concept id
    expect(links[0].label).toBe('the doc');
  });
});

describe('normalizeFrontmatter W2.3 timestamp forms (ADR okf-046, #3276)', () => {
  test('stale_after date-time-with-offset: verbatim value + stale_after_instant (spec-conforming, never squashed)', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter({ stale_after: '2026-12-29T10:30:00+07:00' }, '');
    expect(fm.stale_after).toBe('2026-12-29T10:30:00+07:00');
    expect(fm.stale_after_instant).toBe(DateTime.fromISO('2026-12-29T10:30:00+07:00').toMillis());
  });

  test('stale_after date-only: verbatim + start-of-day-UTC instant (v0.2 behavior preserved)', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter({ stale_after: '2027-03-01' }, '');
    expect(fm.stale_after).toBe('2027-03-01');
    expect(fm.stale_after_instant).toBe(Date.UTC(2027, 2, 1));
  });

  test('stale_after offset-less date-time: verbatim + NULL instant (the invalid form is never fresh)', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter({ stale_after: '2026-12-29T10:30:00' }, '');
    expect(fm.stale_after).toBe('2026-12-29T10:30:00');
    expect(fm.stale_after_instant).toBeNull();
  });

  test('stale_after garbage: verbatim + NULL instant', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter({ stale_after: 'eventually' }, '');
    expect(fm.stale_after).toBe('eventually');
    expect(fm.stale_after_instant).toBeNull();
  });

  test('stale_after Date instance (js-yaml artifact): normalized to date-only + instant (existing behavior kept)', () => {
    const { svc } = make();
    const d = new Date(Date.UTC(2026, 11, 29, 15, 0, 0));
    const fm = svc.normalizeFrontmatter({ stale_after: d }, '');
    expect(fm.stale_after).toBe('2026-12-29');
    expect(fm.stale_after_instant).toBe(Date.UTC(2026, 11, 29));
  });

  test('absent stale_after: null instant (additive field is always present)', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter({}, '');
    expect(fm.stale_after).toBeNull();
    expect(fm.stale_after_instant).toBeNull();
  });

  test('generated.at / verified[].at Date coercion to ISO strings is unchanged (v0.2 regression)', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter(
      {
        generated: { by: 'agent/x', at: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)) },
        verified: [{ by: 'human:alice', at: new Date(Date.UTC(2026, 0, 3)) }]
      },
      ''
    );
    expect(fm.generated.at).toBe('2026-01-02T03:04:05.000Z');
    expect(fm.verified[0].at).toBe('2026-01-03T00:00:00.000Z');
  });

  test('LEGACY REGRESSION: a fully v0.2-shaped concept normalizes identically (families + trust_tier)', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter(
      {
        generated: { by: 'agent/crawler', at: '2026-06-01T00:00:00Z' },
        verified: [{ by: 'human:alice', at: '2026-06-02' }],
        status: 'stable',
        stale_after: '2027-01-01',
        sources: [{ resource: 'x' }]
      },
      ''
    );
    expect(fm.generated.at).toBe('2026-06-01T00:00:00Z');
    expect(fm.verified[0].at).toBe('2026-06-02');
    expect(fm.stale_after).toBe('2027-01-01');
    expect(fm.stale_after_instant).toBe(Date.UTC(2027, 0, 1));
    expect(fm.status).toBe('stable');
    expect(fm.trust_tier).toBe('human-reviewed');
  });
});

describe('deriveTrustTier W2.1 currency (SPEC v0.3 section 5.3, ADR okf-046 #3288)', () => {
  test('a human event OLDER than generated.at is ignored; a current machine event drives machine-confirmed', () => {
    const tier = domainParser.deriveTrustTier(
      [
        { by: 'human:alice', at: '2026-01-01T00:00:00Z' },
        { by: 'agent/bot', at: '2026-06-02T00:00:00Z' }
      ],
      { at: '2026-06-01T00:00:00Z' }
    );
    expect(tier).toBe('machine-confirmed');
  });

  test('a same-instant event COUNTS (the >= semantics)', () => {
    expect(
      domainParser.deriveTrustTier([{ by: 'human:a', at: '2026-06-01T00:00:00Z' }], { at: '2026-06-01T00:00:00Z' })
    ).toBe('human-reviewed');
  });

  test('events missing at or by are IGNORED (only current events count)', () => {
    expect(domainParser.deriveTrustTier([{ by: 'human:a' }], undefined)).toBe('unverified');
    expect(domainParser.deriveTrustTier([{ at: '2026-06-01T00:00:00Z' }], undefined)).toBe('unverified');
    expect(domainParser.deriveTrustTier('not-a-list', undefined)).toBe('unverified');
    expect(domainParser.deriveTrustTier(undefined, undefined)).toBe('unverified');
  });

  test('an offset-less at is never current (the W2.3 never-fresh precedent)', () => {
    expect(domainParser.deriveTrustTier([{ by: 'human:a', at: '2026-06-01T10:00:00' }], undefined)).toBe('unverified');
  });

  test('generated ABSENT: every present event is current (the spec wording, legacy lenient)', () => {
    expect(domainParser.deriveTrustTier([{ by: 'human:a', at: '2020-01-01T00:00:00Z' }], undefined)).toBe(
      'human-reviewed'
    );
  });

  test('generated.at UNPARSEABLE or offset-less: treated as absent (lenient; recorded in the slice)', () => {
    expect(domainParser.deriveTrustTier([{ by: 'human:a', at: '2020-01-01T00:00:00Z' }], { at: 'whenever' })).toBe(
      'human-reviewed'
    );
    expect(
      domainParser.deriveTrustTier([{ by: 'human:a', at: '2020-01-01T00:00:00Z' }], { at: '2026-06-01T10:00:00' })
    ).toBe('human-reviewed');
  });

  test('a FUTURE-dated event stays current (no now-relative bound exists in the spec; recorded)', () => {
    expect(
      domainParser.deriveTrustTier([{ by: 'human:a', at: '9999-12-31T00:00:00Z' }], { at: '2026-06-01T00:00:00Z' })
    ).toBe('human-reviewed');
  });

  test('the legacy 1-arg call keeps working (currency filter applies, generated treated absent)', () => {
    expect(domainParser.deriveTrustTier([{ by: 'human:alice', at: '2026-01-01T00:00:00Z' }])).toBe('human-reviewed');
    expect(domainParser.deriveTrustTier([{ by: 'agent/bot', at: '2026-01-01T00:00:00Z' }])).toBe('machine-confirmed');
  });

  test('LEGACY REGRESSION: a fully v0.2-shaped concept derives the SAME tier as v0.2', () => {
    const { svc } = make();
    const fm = svc.normalizeFrontmatter(
      {
        generated: { by: 'agent/crawler', at: '2026-06-01T00:00:00Z' },
        verified: [{ by: 'human:alice', at: '2026-06-02' }],
        status: 'stable'
      },
      ''
    );
    expect(fm.trust_tier).toBe('human-reviewed');
  });

  test('Date-instance at values (js-yaml artifacts, normalized upstream) still count', () => {
    expect(
      domainParser.deriveTrustTier([{ by: 'human:a', at: new Date(Date.UTC(2026, 5, 2)) }], {
        at: '2026-06-01T00:00:00Z'
      })
    ).toBe('human-reviewed');
  });

  test('W2.1 FLIP: a verified entry WITHOUT at no longer promotes (the spec ignores it)', () => {
    // the pre-W2.1 fixture shape — human:alice with no at — now derives unverified
    expect(domainParser.deriveTrustTier([{ by: 'human:alice' }], undefined)).toBe('unverified');
    const { svc } = make();
    const fm = svc.normalizeFrontmatter({ verified: [{ by: 'human:alice' }] }, '');
    expect(fm.trust_tier).toBe('unverified');
  });
});

describe('W4.1 §6 link resolution (ADR okf-046 #3288)', () => {
  test('body links: external URLs are NOT concept edges; fragments resolve, ids stay verbatim (§6/§6.1, D6)', () => {
    const { svc } = make();
    const links = svc.extractLinks(
      [
        'See [the neighbour](./other.md#intro).',
        'The [customers table](/tables/customers.md) has the join key.',
        'Read [the web page](https://example.org/x.md) online.',
        'Also [a spaced target](my%20concept.md).'
      ].join(' '),
      'self'
    );
    const ids = links.map((l) => l.to_concept_id);
    expect(ids).toContain('other'); // fragment stripped, ./ normalized
    expect(ids).toContain('customers'); // root-joined target, same basename identity
    expect(ids).toContain('my%20concept'); // links keep the RAW id (D6 — stored ids are verbatim data)
    expect(ids).not.toContain('x'); // an absolute URL is NOT a concept edge — no spurious id
    expect(links.some((l) => /example\.org/.test(l.to_concept_id))).toBe(false);
  });

  test('frontmatter links[]: an external target is skipped, a fragment target resolves', () => {
    const { svc } = make();
    const links = svc.extractConceptLinks(
      'no body links here',
      { links: [{ target: './a.md', label: 'rel' }, { target: 'https://elsewhere.org/b.md' }, '/c.md#part'] },
      'self'
    );
    const ids = links.map((l) => l.to_concept_id);
    expect(ids).toEqual(['a', 'c']); // https dropped, fragment stripped
  });

  test('parseConcept end-to-end: an external link in the body never lands in parsed.links', async () => {
    const { svc } = make();
    const raw = [
      '---',
      'concept_id: linker',
      'title: Linker',
      'type: service',
      '---',
      '',
      'See [in-bundle](./linked.md) and [external](https://example.org/z.md).'
    ].join('\n');
    const parsed = await svc.parseConcept(raw, { repo_id: 'r1', path: 'linker.md' });
    const ids = parsed.links.map((l) => l.to_concept_id);
    expect(ids).toEqual(['linked']); // one edge, the in-bundle one
  });
});

describe('W4.1 review round — the §6 gate covers ALL THREE link sources', () => {
  test('wiki-links: an external target mints NO edge; a fragment target resolves (same grammar as the other sources)', () => {
    const { svc } = make();
    const links = domainParser.extractWikiLinks(
      // module-level fn (the factory product does not carry it)
      'See [[https://example.org/x.md|the web one]] and [[other.md#intro|the fragment]] and [[real.md|the real one]].'
    );
    const ids = links.map((l) => l.to_concept_id);
    expect(ids).not.toContain('x'); // no spurious basename edge from an absolute URL
    expect(ids).toContain('other'); // fragment stripped, resolves
    expect(ids).toContain('real');
  });

  test('relations entries ride the same gate (frontmatter relations → extractWikiLinks)', () => {
    const { svc } = make();
    const links = svc.extractConceptLinks(
      'body',
      { relations: { supersedes: ['[[https://old.example/y.md|old]]'] } },
      'self'
    );
    expect(links).toEqual([]); // an absolute URL in a relation is not a concept edge
  });
});
