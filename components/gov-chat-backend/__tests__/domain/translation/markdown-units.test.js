'use strict';

// The pure arithmetic of a markdown translation: batching and flattening.
// The invariant under test is the one the translation service relies on to
// match a translated batch back to the text node it came from: the batches
// are a CONTIGUOUS partition, so flattening them in batch order restores the
// original order - whatever the batch sizes.

const { intoBatches, flattenBatches } = require('../../../src/domain/translation/markdown-units');

describe('intoBatches / flattenBatches', () => {
  test('flattening the batches restores the original order', () => {
    const items = ['a', 'b', 'c', 'd', 'e'];
    expect(flattenBatches(intoBatches(items, 3))).toEqual(items);
    expect(flattenBatches([])).toEqual([]);
  });

  test('uneven batches keep their order: the last one is the short one', () => {
    expect(intoBatches([1, 2, 3, 4, 5], 2)).toEqual([
      [1, 2, 3],
      [4, 5]
    ]);
    expect(flattenBatches(intoBatches([1, 2, 3, 4, 5], 2))).toEqual([1, 2, 3, 4, 5]);
  });

  test('fewer items than batches yields one batch per item', () => {
    expect(intoBatches([1, 2], 5)).toEqual([[1], [2]]);
    expect(flattenBatches(intoBatches([1, 2], 5))).toEqual([1, 2]);
  });

  test('a non-positive or non-finite batch count means one batch', () => {
    for (const bad of [0, -2, NaN, Infinity]) {
      expect(intoBatches(['x', 'y'], bad)).toEqual([['x', 'y']]);
    }
  });
});
