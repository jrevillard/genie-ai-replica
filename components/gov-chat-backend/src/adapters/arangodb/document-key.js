// The bare key of an ArangoDB document id: 'conversations/abc' -> 'abc'.
// ArangoDB's collection/key format is storage-engine vocabulary, so it lives
// with the engine's adapter, never in the domain.
/**
 * @param {string} id
 * @returns {string}
 */
function documentKey(id) {
  if (id == null) return null;
  return String(id).split('/').pop();
}

module.exports = { documentKey };
