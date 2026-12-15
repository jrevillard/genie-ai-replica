/**
 * The pure arithmetic of a markdown translation: which text units to send,
 * how they are grouped, and how the translated cores are put back around
 * their original structural edges.
 *
 * The translation service parses the markdown into an AST (a library, an
 * I/O-shaped step), collects the text nodes, and stringifies the result.
 * Everything between those steps is plain computation over arrays of
 * strings, and it lives here so it can be reasoned about and tested without
 * a backend, a cache, or an AST.
 */

const { splitEdges } = require('./text-edges');

/**
 * Groups items into `batchCount` contiguous batches, in order (for a
 * positive INTEGER count; the count is a parallel-call budget).
 *
 * The batch size is `ceil(items.length / batchCount)`, so the last batch may
 * be shorter and the number of batches is `ceil(length / size)` — which is
 * `batchCount` unless the items do not divide evenly enough to fill it. The
 * order of the items is preserved when the batches are flattened back, which
 * is what lets a translated batch be matched to the text node it came from.
 *
 * @param {Array} items - The items to group.
 * @param {number} batchCount - The desired number of parallel batches (clamped to >= 1).
 * @returns {Array<Array>} The batches, in order.
 */
function intoBatches(items, batchCount) {
  // A non-positive count would make the step zero or negative: the loop
  // below would never advance (or would run backwards) forever.
  // Positive finite counts pass through unchanged (the legacy grouping);
  // 0, negatives, NaN and Infinity all mean one batch.
  const count = Number.isFinite(batchCount) && batchCount > 0 ? batchCount : 1;
  const batchSize = Math.ceil(items.length / count);
  const batches = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize));
  }
  return batches;
}

/**
 * Flattens the batches back into the nodes' order.
 *
 * The invariant this keeps is the one batching promises: a contiguous
 * partition, flattened in batch order, is the original order. The caller
 * matches the flattened result to the text nodes index by index, so a batch
 * consumed out of order (or a batch that answers a different count) would
 * silently shift every later translation onto the wrong node.
 *
 * @param {Array<Array>} batches - The batches, in their original order.
 * @returns {Array} The items, in the order they were batched.
 */
function flattenBatches(batches) {
  return batches.flat();
}

/**
 * Plans the unit work of a markdown translation.
 *
 * Each text node value is split into a leading edge, a translatable core and
 * a trailing edge ({@link splitEdges}). Only the cores are sent to the model
 * — the edges are structural (whitespace, punctuation) and are re-applied
 * verbatim afterwards. The cores are grouped into the parallel batches the
 * backend translates.
 *
 * @param {string[]} values - The text node values, in document order.
 * @param {number} batchCount - The desired number of parallel batches (clamped to >= 1).
 * @returns {{edges: Array<{lead: string, core: string, trail: string}>, batches: string[][]}}
 *   The edges per node and the batched cores (in the nodes' order).
 */
function planTranslationUnits(values, batchCount) {
  const edges = values.map((value) => splitEdges(value));
  return {
    edges,
    batches: intoBatches(
      edges.map((edge) => edge.core),
      batchCount
    )
  };
}

/**
 * Re-applies the original structural edges around the translated cores.
 *
 * The model is asked for the core only, so it never sees (and can never
 * drop) the leading punctuation or trailing whitespace. A missing
 * translation falls back to an empty string rather than the literal
 * `undefined`, so a short result array still produces a well-formed value.
 *
 * @param {Array<{lead: string, core: string, trail: string}>} edges - The edges per node.
 * @param {string[]} translations - The translated cores, in the same order.
 * @returns {string[]} The reconstructed text node values.
 */
function applyTranslations(edges, translations) {
  return edges.map((edge, index) => edge.lead + (translations[index] || '') + edge.trail);
}

module.exports = { intoBatches, flattenBatches, planTranslationUnits, applyTranslations };
