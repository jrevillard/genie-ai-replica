// metrics.js — Custom application metrics wrapper
// Uses the MeterProvider already configured in tracing.js via NodeSDK.
// Import @opentelemetry/api (stable API), not the SDK.

const { metrics } = require('@opentelemetry/api');

// The meter scope carries the SAME identity as the OTel resource's
// `service.name` — `backend`, hard-coded in tracing.js. The Python
// overlay's meter scope reads the very name its resource carries
// (`setup_tracing`'s service_name), so the two tiers behave alike. A
// scope naming a DIFFERENT service splits the backend's instruments from
// its traces, and the two can then never be correlated (#2519). No env
// override: the resource's name is not overridable either — an operator
// renames the component at the Compose layer.
const SERVICE_NAME = 'backend';
const SERVICE_VERSION = process.env.npm_package_version || '1.0.0';

/**
 * Returns a meter instance for creating custom instruments.
 * The MeterProvider is configured by NodeSDK in tracing.js.
 * @returns {import('@opentelemetry/api').Meter}
 */
function getMeter() {
  return metrics.getMeter(SERVICE_NAME, SERVICE_VERSION);
}

module.exports = {
  getMeter
};
