// The ArangoDB connector of the scope-catalog port: resolve EN labels to the
// category and service ids they name. It owns the collection names, the
// foreign-key fields and the translation-then-nameEN fallback AQL; the query
// service keeps its policy (which lookups to run, what to log, de-duplication).
const { aql } = require('arangojs');
const { drain } = require('./cursor');

/**
 * @param {{getDb: () => Object}} deps - resolves the live Arango handle
 */
function createScopeCatalog({ getDb }) {
  // Both queries carry LIMIT 1: the first row of one drained batch.
  const first = async (query) => (await drain(getDb(), query))[0];

  return {
    async resolveCategoryId(englishLabel) {
      const translated = await first(aql`
        FOR trans IN serviceCategoryTranslations
          FILTER LOWER(trans.languageCode) == 'en'
          FILTER trans.translation == ${englishLabel}
          LIMIT 1
          RETURN trans.serviceCategoryId
      `);
      if (translated) return translated;
      const named = await first(aql`
        FOR cat IN serviceCategories
          FILTER cat.nameEN == ${englishLabel}
          LIMIT 1
          RETURN cat._key
      `);
      return named || null;
    },

    async resolveServiceIds(englishLabels) {
      const matched = await drain(
        getDb(),
        aql`
        FOR trans IN serviceTranslations
          FILTER LOWER(trans.languageCode) == 'en'
          FILTER trans.translation IN ${englishLabels}
          RETURN DISTINCT { label: trans.translation, serviceId: trans.serviceId }
      `
      );
      const ids = matched.map((pair) => pair.serviceId);
      // A label the translation lookup did not answer for is the input of the
      // nameEN fallback (an entity imported outside the write path).
      const matchedLabels = new Set(matched.map((pair) => pair.label));
      const unmatched = englishLabels.filter((label) => !matchedLabels.has(label));
      if (unmatched.length > 0) {
        const fallback = await drain(
          getDb(),
          aql`
          FOR svc IN services
            FILTER svc.nameEN IN ${unmatched}
            RETURN svc._key
        `
        );
        ids.push(...fallback);
      }
      // One service can answer through BOTH paths: the connector that sees
      // them both counts it once.
      return [...new Set(ids)];
    }
  };
}

module.exports = { createScopeCatalog };
