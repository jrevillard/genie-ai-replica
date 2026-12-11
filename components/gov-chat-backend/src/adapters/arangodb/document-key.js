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

/**
 * The key when the id names this collection (a bare key, or its own prefix),
 * null when it names another one: a copied id is a miss, never another entity.
 * @param {string} id
 * @param {string} collection
 * @returns {string|null}
 */
function strictDocumentKey(id, collection) {
  const key = documentKey(id);
  if (typeof id === 'string' && id.includes('/') && id !== `${collection}/${key}`) return null;
  return key;
}

module.exports = { documentKey, strictDocumentKey };
