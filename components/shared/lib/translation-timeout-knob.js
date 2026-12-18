// The TRANSLATION_TIMEOUT_MS operator knob's parse (#2666) — the one bound
// on ONE translation (#2799). Consumers apply it at their own module load
// (the host translation service's outer race, the CPU backend's per-call
// wait) and keep their own log line, so the value is the same everywhere
// and all the bounds move together. Pure: the environment comes in as an
// argument, nothing is logged here.
//
// Default 1 hour for large documents; TRANSLATION_TIMEOUT_MS shortens it
// for a deployment whose callers carry a tighter HTTP deadline than that.
// Only the PLAIN DECIMAL INTEGER spelling is honored: parseInt would read
// '5e9' as 5 — a 5 ms bound nobody asked for. Values below 1 fall back to
// the default; values above 2^31-1 saturate at Node's setTimeout ceiling
// (the largest delay it can arm).
const { parsePositiveInt } = require('./validation-utils');

const TRANSLATION_TIMEOUT_DEFAULT_MS = 3600000;
const TRANSLATION_TIMEOUT_CEILING_MS = 2147483647;

/**
 * @param {Object} [env] - the environment to read (defaults to process.env)
 * @returns {{value: number, raw: string|undefined}} the parsed bound and
 *   the raw spelling it was read from (undefined when unset)
 */
function parseTranslationTimeoutMs(env = process.env) {
  const rawTimeoutMs = env.TRANSLATION_TIMEOUT_MS;
  const value = parsePositiveInt(
    rawTimeoutMs !== undefined && /^\d+$/.test(rawTimeoutMs) ? rawTimeoutMs : undefined,
    TRANSLATION_TIMEOUT_DEFAULT_MS,
    { min: 1, max: TRANSLATION_TIMEOUT_CEILING_MS }
  );
  return { value, raw: rawTimeoutMs };
}

module.exports = { parseTranslationTimeoutMs, TRANSLATION_TIMEOUT_DEFAULT_MS, TRANSLATION_TIMEOUT_CEILING_MS };
