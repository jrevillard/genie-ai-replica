const { logger, parsePositiveInt } = require('../../shared-lib');

// The TRANSLATION_TIMEOUT_MS operator knob (#2666) — the one bound on ONE
// translation, read here so the whole translation family shares a single
// parse of it (#2799). It arms the translation service's outer race (both
// the markdown pipeline and the plain-text path, #2797) and the CPU
// backend's per-call wait. Default 1 hour for large documents;
// TRANSLATION_TIMEOUT_MS shortens it for a deployment whose callers carry
// a tighter HTTP deadline than that — the same value everywhere, so all
// the bounds move together. Only the PLAIN DECIMAL INTEGER spelling is
// honored: parseInt would read '5e9' as 5 — a 5 ms bound nobody asked for.
// Values below 1 fall back to the default; values above 2^31-1 saturate at
// Node's setTimeout ceiling (the largest delay it can arm).
const rawTimeoutMs = process.env.TRANSLATION_TIMEOUT_MS;
const TRANSLATION_TIMEOUT_MS = parsePositiveInt(
  rawTimeoutMs !== undefined && /^\d+$/.test(rawTimeoutMs) ? rawTimeoutMs : undefined,
  3600000,
  { min: 1, max: 2147483647 }
);
// Say what the knob resolved to: a misconfigured value (garbage → default,
// above the ceiling → saturation) must not silently become a different
// bound than the operator set.
if (rawTimeoutMs !== undefined && rawTimeoutMs !== '') {
  if (String(TRANSLATION_TIMEOUT_MS) === rawTimeoutMs) {
    logger.info(`[TRANSLATION-CONFIG] TRANSLATION_TIMEOUT_MS=${TRANSLATION_TIMEOUT_MS}ms (knob applied)`);
  } else {
    logger.warn(
      `[TRANSLATION-CONFIG] TRANSLATION_TIMEOUT_MS=${rawTimeoutMs} is not honored as written — the bound is ${TRANSLATION_TIMEOUT_MS}ms (a plain integer in [1, 2147483647] is required)`
    );
  }
}

module.exports = { TRANSLATION_TIMEOUT_MS };
