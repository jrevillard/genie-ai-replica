const {
  intoBatches,
  planTranslationUnits,
  applyTranslations
} = require('../../../src/domain/translation/markdown-units');

it('clamps a non-positive batch count instead of looping forever', () => {
  expect(intoBatches(['a', 'b'], 0)).toEqual([['a', 'b']]);
  expect(intoBatches(['a', 'b'], -3)).toEqual([['a', 'b']]);
});

describe('intoBatches', () => {
  test('groups items in order into the requested number of batches', () => {
    expect(intoBatches([1, 2, 3, 4, 5, 6], 3)).toEqual([
      [1, 2],
      [3, 4],
      [5, 6]
    ]);
  });

  test('the last batch may be shorter', () => {
    expect(intoBatches([1, 2, 3, 4, 5], 3)).toEqual([[1, 2], [3, 4], [5]]);
  });

  test('flattening the batches restores the original order', () => {
    const items = ['a', 'b', 'c', 'd', 'e'];
    expect(intoBatches(items, 3).flat()).toEqual(items);
  });

  test('fewer items than batches yields one batch per item', () => {
    expect(intoBatches([1, 2], 5)).toEqual([[1], [2]]);
  });

  test('no items yields no batches', () => {
    expect(intoBatches([], 5)).toEqual([]);
  });
});

describe('planTranslationUnits', () => {
  test('splits each value into edges and batches the cores', () => {
    const { edges, batches } = planTranslationUnits([': Choose hives.', ' Really?'], 2);
    const cores = edges.map((edge) => edge.core);

    expect(edges).toEqual([
      { lead: ': ', core: 'Choose hives.', trail: '' },
      { lead: ' ', core: 'Really?', trail: '' }
    ]);
    expect(cores).toEqual(['Choose hives.', 'Really?']);
    expect(batches).toEqual([['Choose hives.'], ['Really?']]);
  });

  test('an empty input plans no work', () => {
    expect(planTranslationUnits([], 5)).toEqual({ edges: [], batches: [] });
  });
});

describe('applyTranslations', () => {
  test('re-applies the original edges around each translation', () => {
    const edges = [
      { lead: ': ', core: 'Heading', trail: ' ' },
      { lead: ' ', core: 'Body', trail: '' }
    ];
    expect(applyTranslations(edges, ['Titre', 'Corps'])).toEqual([': Titre ', ' Corps']);
  });

  test('a missing translation falls back to the edge-bounded empty string', () => {
    const edges = [
      { lead: '« ', core: 'x', trail: '' },
      { lead: '', core: 'y', trail: '?' }
    ];
    expect(applyTranslations(edges, ['un'])).toEqual(['« un', '?']);
  });
});
