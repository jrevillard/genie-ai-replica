'use strict';

// The service-category service as the analytics suites see it. The
// dashboard aggregate localizes the category names through it, and both
// suites assert the aggregate's own shape — the taxonomy is not what
// they are about. Shared so the two copies cannot drift: one suite
// would otherwise fail on a missing method the other has.
//
// Only the three methods these suites touch are stubbed (the module
// itself exposes more). A caller that reaches for another one fails
// loudly — "not a function" — instead of reading an empty answer.
module.exports = {
  init: jest.fn().mockResolvedValue(undefined),
  getAllCategoriesWithServices: jest.fn().mockResolvedValue([]),
  getCategoryTranslations: jest.fn().mockResolvedValue([])
};
