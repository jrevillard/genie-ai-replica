// The ArangoDB connector of the collection-usage port. It owns the arangojs
// collection API and the driver-shape decode of figures(); the admin
// dashboard service keeps its formatting, totals and logging.
// Deep import, not the '../../../shared-lib' barrel: the barrel pulls the
// whole shared surface (express-rate-limit, geoip-lite, ...) and those
// dependencies do not resolve from shared/lib under Jest.
const { readCollectionUsage } = require('../../../shared-lib/format-utils');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createCollectionUsage({ getDb }) {
  return {
    async summarizeCollectionUsage() {
      const collections = await getDb().collections();
      return Promise.all(
        collections.map(async (collection) => {
          // A collection without figures answers nothing: the shared decode
          // reads missing values as 0.
          const figures = (await collection.figures()) || {};
          const usage = readCollectionUsage(figures, collection.name);
          return { name: collection.name, count: usage.count, size: usage.size };
        })
      );
    }
  };
}

module.exports = { createCollectionUsage };
