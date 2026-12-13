'use strict';

// The service-category service as the analytics suites see it. The
// dashboard aggregate localizes the category names through it, and both
// suites assert the aggregate's own shape — the taxonomy is not what
// they are about. Shared so the two copies cannot drift: one suite
// would otherwise fail on a missing method the other has.
//
// The surface mirrors the real module's (getCategoryTranslations is not
// called by either suite today): a partial stand-in fails later, with a
// confusing "not a function" instead of a clear missing stub.
module.exports = {
  init: jest.fn().mockResolvedValue(undefined),
  getAllCategoriesWithServices: jest.fn().mockResolvedValue([]),
  getCategoryTranslations: jest.fn().mockResolvedValue([])
};
