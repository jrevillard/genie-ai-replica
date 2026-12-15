// The pagination block a list response carries. Shared: the chat-history and
// query services answer with the same shape, and a change here must reach both.
/**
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

module.exports = { paginationOf };
