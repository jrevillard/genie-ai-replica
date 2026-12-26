/**
 * The satisfaction period keys the analytics service emits, and the i18n path
 * that carries their display text.
 *
 * The backend owns the vocabulary (SATISFACTION_PERIOD_KEYS in
 * components/gov-chat-backend/src/domain/analytics/satisfaction-periods.js); the contract
 * test in src/__tests__/services/satisfactionPeriodContract.test.js keeps the
 * two sides in step.
 */
export const SATISFACTION_PERIOD_KEYS = ['current', 'week1', 'week2', 'week3', 'week4'];

const LABEL_PATH_PREFIX = 'analytics.timePeriods.';

/**
 * Translate a satisfaction period key into its display text. A value that is
 * not a period key is returned unchanged.
 * @param {String} key - Period key (e.g. 'week2') or a plain label
 * @param {Function} translate - translation function (e.g. the injected $t)
 * @returns {String} The translated label
 */
export function periodLabel(key, translate) {
  if (typeof translate !== 'function') {
    return key;
  }
  const path = `${LABEL_PATH_PREFIX}${key}`;
  const translation = translate(path);
  return translation === path ? key : translation;
}
