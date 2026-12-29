const { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } = require('@opentelemetry/core');

/**
 * The propagator GENIE.AI installs on the Node side.
 *
 * Exported as a factory rather than built inline in tracing.js so a test can
 * assert on the exact propagator production uses. The Python services already
 * use the OTel default composite (they never call set_global_textmap); a
 * trace-context-only propagator here is what makes the two sides asymmetric,
 * and a baggage entry set on the Node side would never reach the Python
 * services.
 *
 * Injection goes through the global propagator installed on the SDK, whose
 * `inject` supplies the default setter. Calling this propagator's `inject`
 * directly is a different story: @opentelemetry/core v2 gives the setter no
 * default, and CompositePropagator swallows the resulting TypeError as a
 * diag warning, so a missing setter is indistinguishable from "no baggage".
 * Pass `defaultTextMapSetter` explicitly if you ever call it by hand.
 *
 * @returns {CompositePropagator}
 */
function createGeniePropagator() {
  return new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()]
  });
}

module.exports = { createGeniePropagator };
