// Pure request-shaping for the conversation and folder updates: which fields
// a partial update may carry, and the key a full document id names.

/**
 * The bare key of a document id: 'conversations/abc' -> 'abc', 'abc' -> 'abc'.
 * @param {string} id
 * @returns {string}
 */
function documentKey(id) {
  return id.includes('/') ? id.split('/').pop() : id;
}

/**
 * Keep only the allowed fields, treating null exactly like absent.
 *
 * Several clients serialise *every* optional field, writing null for the ones
 * the caller did not set (the Flutter OpenAPI client's generated toJson() does
 * this). Letting null through wrote `isArchived: null` over a stored `false`,
 * and the list queries filter on `isArchived == false` -- in AQL `null ==
 * false` is false, so the record vanished from the user's own list. A partial
 * update must never erase a field the caller did not intend to set.
 *
 * @param {Object} updateData - the caller's body, in any shape
 * @param {string[]} allowedFields
 * @returns {Object} only the allowed, non-null fields
 */
function pickAllowedFields(updateData, allowedFields) {
  const picked = {};
  for (const field of allowedFields) {
    if (updateData[field] !== undefined && updateData[field] !== null) {
      picked[field] = updateData[field];
    }
  }
  return picked;
}

/**
 * The pagination block a list response carries.
 * @param {number} totalCount
 * @param {number} limit
 * @param {number} offset
 * @returns {{total: number, limit: number, offset: number, pages: number, currentPage: number}}
 */
function paginationOf(totalCount, limit, offset) {
  return {
    total: totalCount,
    limit,
    offset,
    pages: Math.ceil(totalCount / limit),
    currentPage: Math.floor(offset / limit) + 1
  };
}

module.exports = { documentKey, pickAllowedFields, paginationOf };
