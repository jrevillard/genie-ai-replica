/**
 * Which translation backend to run, decided from the deployment's
 * configuration alone.
 *
 * The service used to decide this inline, mixed with constructing and
 * initialising the backends. The rule is pure: it reads two facts about the
 * deployment and names one outcome. The I/O that follows from the outcome
 * (constructing a backend, initialising it, probing the GPU) stays in the
 * service, which interprets the decision.
 *
 * The policy, in order:
 *
 * 1. A GPU API that the deployment NAMED is mandatory. Two independent
 *    signals say one was named, and either is enough: a remote GPU node
 *    host, or an explicit translation endpoint (a deployment may route
 *    through a proxy that sets only the endpoint). No value of
 *    TRANSLATION_BACKEND changes that — `cpu`, `gpu`, `auto`, unset and even
 *    an invalid value all resolve to the GPU, so the knob is not an input to
 *    this branch and none of its values gets special treatment there.
 * 2. With no GPU API named, the CPU backend is a legitimate outcome and
 *    TRANSLATION_BACKEND decides between the two. `auto` (also what unset or
 *    empty means) is the one-shot probe: try the GPU, fall back to the CPU.
 * 3. Any other value is refused. The refusal is silent about which values
 *    are legal here; the caller owns the message it shows.
 */

// The decision vocabulary. A frozen enum object whose values are plain
// strings, so an outcome reads the same in a log line and in a test
// assertion.
const BACKEND_DECISION = Object.freeze({
  GPU: 'gpu',
  CPU: 'cpu',
  PROBE_GPU_THEN_CPU: 'probe-gpu-then-cpu',
  INVALID: 'invalid'
});

// The value TRANSLATION_BACKEND takes when the deployment set none. Owned
// here so the service's env read and this decision share one default.
const DEFAULT_REQUESTED_BACKEND = 'auto';

/**
 * Decides which translation backend the deployment's configuration asks for.
 *
 * @param {object} config - The two facts the decision reads.
 * @param {boolean} config.gpuApiConfigured - Whether the deployment NAMED a
 *   GPU API (a GPU node host, or an explicit translation endpoint).
 * @param {string} [config.requestedBackend] - TRANSLATION_BACKEND as the
 *   deployment set it. Undefined or empty means `auto`, the same default the
 *   service applies when it reads the environment; any other value
 *   (null included) is matched exactly and refused if unknown.
 * @returns {string} One of the BACKEND_DECISION values. Called with no
 *   argument at all, the defaults (no GPU API named, `auto`) yield
 *   BACKEND_DECISION.PROBE_GPU_THEN_CPU. BACKEND_DECISION.INVALID is the
 *   refusal: the caller reports it with the value it received.
 */
function decideBackend({ gpuApiConfigured, requestedBackend } = {}) {
  // A configured GPU API outranks the knob AND its validation: the knob is
  // not consulted at all on this branch.
  if (gpuApiConfigured) return BACKEND_DECISION.GPU;

  // Undefined and empty are `auto` (the service's own env default). Only
  // these two forms are normalized: any other value is matched exactly, so
  // `CPU`, `autoo` or null is a refusal rather than a silent guess.
  const requested =
    requestedBackend === undefined || requestedBackend === '' ? DEFAULT_REQUESTED_BACKEND : requestedBackend;

  switch (requested) {
    case 'cpu':
      return BACKEND_DECISION.CPU;
    case 'gpu':
      return BACKEND_DECISION.GPU;
    case 'auto':
      return BACKEND_DECISION.PROBE_GPU_THEN_CPU;
    default:
      return BACKEND_DECISION.INVALID;
  }
}

module.exports = { BACKEND_DECISION, DEFAULT_REQUESTED_BACKEND, decideBackend };
