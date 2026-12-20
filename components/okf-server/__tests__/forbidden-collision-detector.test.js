// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// #2334 WI-3 — the forbidden-collision detector: pure-function unit tests.
// Synthetic fixtures only (the issue's deployment citations are scenario
// shapes, not data): a forbidden tag whose lemma equals a noun common in
// >=3 PASSING queries; a control repo with clean lexical separation; the
// token-boundary law ("art" is not in "start"); plural lemmas; stopword
// safety; the reword/flag proposals.

const {
  tokenize,
  lemmatize,
  claimedNegative,
  detectForbiddenCollisions
} = require('../src/domain/head/forbidden-collision-detector');

describe('tokenize + lemmatize (#2334 — the token law)', () => {
  it('splits on non-alphanumerics, lowercases, drops stopwords', () => {
    expect(tokenize('Law-of-the-Sea reports')).toEqual(['law', 'sea', 'reports']);
    expect(tokenize("Women's Health Services")).toEqual(["women's", 'health', 'services']);
    expect(tokenize('the of and')).toEqual([]);
    expect(tokenize('')).toEqual([]);
    expect(tokenize(null)).toEqual([]);
  });

  it('keeps whole tokens only — the substring law lives in the matcher, not here', () => {
    expect(tokenize('start partly art')).toEqual(['start', 'partly', 'art']);
  });

  it('lemmatizes conservatively: plurals collapse, analysis/status do not mangle', () => {
    expect(lemmatize('songs')).toBe('song');
    expect(lemmatize('cities')).toBe('city');
    expect(lemmatize('boxes')).toBe('box');
    expect(lemmatize('matches')).toBe('match');
    expect(lemmatize('ideas')).toBe('idea');
    expect(lemmatize('song')).toBe('song');
    expect(lemmatize('analysis')).toBe('analysis'); // no 'is'-strip
    expect(lemmatize('status')).toBe('status'); // no 'us'-strip
    expect(lemmatize("women's")).toBe('women');
    expect(lemmatize('art')).toBe('art');
    expect(lemmatize('')).toBe('');
  });
});

describe('detectForbiddenCollisions (#2334 fixture)', () => {
  // The scenario shape: a repo's forbidden tag shares its lemma with a
  // noun common in the repo's PASSING queries. The 0.58 cosine the issue
  // cites is encoded as the fixture's expected regression value; the card's
  // max_cosine is always MEASURED (the run's forbidden_cosine on the row).
  const COLLIDING_ROWS = [
    {
      query: 'Annual budget analysis for the finance committee',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: 0.58,
      tag_veto: null
    },
    {
      query: 'Risk analysis of the new dam project',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: 0.52,
      tag_veto: null
    },
    {
      query: 'Stakeholder analysis workshop notes',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: null,
      tag_veto: null
    },
    {
      query: 'Budget analysis annex tables',
      kind: 'positive',
      under_test_wins_head: false,
      winner: 'rival-1',
      forbidden_cosine: 0.61,
      tag_veto: 'analysis'
    },
    {
      query: 'Maritime boundaries treaty text',
      kind: 'positive',
      under_test_wins_head: true,
      forbidden_cosine: 0.03,
      tag_veto: null
    }
  ];

  it('detects the collision card: 3 passing queries collide, max_cosine measured, passing/lost split kept', () => {
    const cards = detectForbiddenCollisions(COLLIDING_ROWS, ['analysis']);
    expect(cards).toHaveLength(1);
    const c = cards[0];
    expect(c.forbidden_tag).toBe('analysis');
    expect(c.colliding_queries).toHaveLength(4);
    expect(c.colliding_queries.filter((q) => !q.lost)).toHaveLength(3); // >=3 PASSING queries collide
    expect(c.max_cosine).toBe(0.61); // max over the colliding rows' MEASURED cosines (lost row included)
    expect(c.proposal).toMatchObject({ kind: 'reword', tag: 'analysis', suggestion: 'analytics' });
  });

  it('zero false cards on the control repo (clean lexical separation)', () => {
    const control = [
      {
        query: 'Bird species identification field guide',
        kind: 'positive',
        under_test_wins_head: true,
        forbidden_cosine: 0.02
      },
      { query: 'Migration patterns of waders', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.05 }
    ];
    expect(detectForbiddenCollisions(control, ['taxonomy', 'nomenclature'])).toEqual([]);
  });

  it('the token law: "art" does not match "start" or "partly", matches the art query', () => {
    const rows = [
      { query: 'How to start a small business', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.44 },
      { query: 'Partly cloudy weather outlook', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.41 },
      {
        query: 'Street art festivals in the city',
        kind: 'positive',
        under_test_wins_head: true,
        forbidden_cosine: 0.57
      }
    ];
    const cards = detectForbiddenCollisions(rows, ['art']);
    expect(cards).toHaveLength(1);
    expect(cards[0].colliding_queries.map((q) => q.query)).toEqual(['Street art festivals in the city']);
    expect(cards[0].proposal).toMatchObject({ kind: 'reword', suggestion: 'artwork' });
  });

  it('plural lemmas collide: songs<->song, cities<->city', () => {
    const rows = [
      { query: 'Folk song archive recordings', kind: 'positive', under_test_wins_head: true, forbidden_cosine: null },
      { query: 'City tourism strategy', kind: 'positive', under_test_wins_head: true, forbidden_cosine: null }
    ];
    const cards = detectForbiddenCollisions(rows, ['folk songs', 'coastal cities']);
    expect(cards).toHaveLength(2);
    expect(cards[0].forbidden_tag).toBe('folk songs');
    expect(cards[0].colliding_queries[0].query).toBe('Folk song archive recordings');
    expect(cards[1].forbidden_tag).toBe('coastal cities');
    expect(cards[1].colliding_queries[0].query).toBe('City tourism strategy');
    // multi-word tag whose colliding lemma lacks a variant -> flag, not reword
    expect(cards[0].proposal.kind).toBe('flag');
  });

  it('stopword safety: law-of-the-sea does not collide on the/of alone', () => {
    const rows = [{ query: 'the of', kind: 'positive', under_test_wins_head: true }];
    expect(detectForbiddenCollisions(rows, ['law-of-the-sea'])).toEqual([]);
  });

  it('flag proposal when the colliding lemma has no dictionary variant', () => {
    const rows = [
      { query: 'Taxonomy of coastal fish', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.6 }
    ];
    const cards = detectForbiddenCollisions(rows, ['taxonomy']);
    expect(cards).toHaveLength(1);
    expect(cards[0].proposal).toMatchObject({ kind: 'flag', tag: 'taxonomy' });
    expect(cards[0].max_cosine).toBe(0.6);
  });

  it('tolerates junk: empty/missing rows and tags, null cosines, error rows never count lost', () => {
    expect(detectForbiddenCollisions([], ['analysis'])).toEqual([]);
    expect(detectForbiddenCollisions(COLLIDING_ROWS, [])).toEqual([]);
    expect(detectForbiddenCollisions(null, ['analysis'])).toEqual([]);
    expect(detectForbiddenCollisions(undefined, undefined)).toEqual([]);
    const errCards = detectForbiddenCollisions(
      [{ query: 'analysis of flood data', kind: 'positive', error: 'boom' }],
      ['analysis']
    );
    expect(errCards).toHaveLength(1);
    expect(errCards[0].colliding_queries[0].lost).toBe(false);
    expect(errCards[0].max_cosine).toBe(null); // nothing measured on the row
  });

  it('a tag literally named constructor flags for a human — never inherits a prototype value', () => {
    const rows = [
      { query: 'constructor patterns in the wild', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.5 }
    ];
    const cards = detectForbiddenCollisions(rows, ['constructor']);
    expect(cards).toHaveLength(1);
    expect(cards[0].proposal.kind).toBe('flag');
  });

  it('a tag with no tokens (stopword-only) never mints a card', () => {
    const rows = [{ query: 'the of and', kind: 'positive', under_test_wins_head: true }];
    expect(detectForbiddenCollisions(rows, ['the', 'of-the'])).toEqual([]);
  });
});

describe('#2334 fix round (code-review high) — accents, stopwords, positive-only evidence', () => {
  it('accents fold: número does not fragment; no false card on gestión de recursos', () => {
    const rows = [
      { query: 'Gestión de recursos hídricos', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.1 }
    ];
    expect(detectForbiddenCollisions(rows, ['número'])).toEqual([]);
    // a REAL accented collision still matches — and matches its unaccented form
    const cards = detectForbiddenCollisions(rows, ['gestión']);
    expect(cards).toHaveLength(1);
    expect(cards[0].forbidden_tag).toBe('gestión');
    expect(cards[0].colliding_queries).toHaveLength(1);
  });

  it('cross-language stopwords: ley de acceso does not collide on de', () => {
    const rows = [
      { query: 'Gestión de recursos', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.2 }
    ];
    expect(detectForbiddenCollisions(rows, ['ley de acceso'])).toEqual([]);
  });

  it('only positives collide: a tag covering a negative is working, not sabotaging', () => {
    const rows = [
      {
        query: 'Geography of the Paris basin',
        kind: 'negative',
        cls: 'off-domain',
        head_claimed: false,
        forbidden_cosine: 0.7,
        tag_veto: 'geography'
      },
      {
        query: 'Geography curriculum standards',
        kind: 'positive',
        under_test_wins_head: true,
        forbidden_cosine: 0.3,
        tag_veto: null
      }
    ];
    const cards = detectForbiddenCollisions(rows, ['geography']);
    expect(cards).toHaveLength(1);
    expect(cards[0].colliding_queries).toHaveLength(1); // the POSITIVE only
    expect(cards[0].colliding_queries[0].query).toBe('Geography curriculum standards');
    expect(cards[0].negatives_covered).toBe(1);
    expect(cards[0].max_cosine).toBe(0.3); // measured on the positive row only — not the negative the tag rightly covers
  });

  it('a tag colliding with ONLY negatives mints no card at all', () => {
    const rows = [
      { query: 'Capital of France', kind: 'negative', cls: 'off-domain', head_claimed: false, forbidden_cosine: 0.7 }
    ];
    expect(detectForbiddenCollisions(rows, ['geography'])).toEqual([]);
  });

  it('proposal normalization: a quote-wrapped tag still recognizes its own lemma', () => {
    const rows = [
      { query: 'Street art festivals', kind: 'positive', under_test_wins_head: true, forbidden_cosine: 0.57 }
    ];
    const cards = detectForbiddenCollisions(rows, ["'art'"]);
    expect(cards).toHaveLength(1);
    expect(cards[0].proposal).toMatchObject({ kind: 'reword', suggestion: 'artwork' });
  });
});

describe('#2338 WI-7 — the claimedNegative family predicate', () => {
  it('a claimed negative is any non-positive kind the gate claimed; error/null rows are not', () => {
    expect(claimedNegative({ kind: 'negative', cls: 'confusable', head_claimed: true })).toBe(true);
    expect(claimedNegative({ kind: 'negative', head_claimed: false })).toBe(false);
    expect(claimedNegative({ kind: 'negative', head_claimed: null })).toBe(false);
    expect(claimedNegative({ kind: 'positive', head_claimed: true })).toBe(false);
    expect(claimedNegative({ kind: null, head_claimed: true })).toBe(false);
    expect(claimedNegative({})).toBe(false);
    expect(claimedNegative(null)).toBe(false);
  });
});
