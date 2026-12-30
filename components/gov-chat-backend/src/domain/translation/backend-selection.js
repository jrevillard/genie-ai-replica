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
 * 1. A GPU API that the deployment NAMED with an explicit knob keeps the
 *    strict GPU semantics: `gpu` demanded it outright, `cpu` was already
 *    outranked by the named API (the knob never downgraded a deployment to a
 *    local model), and an invalid value never reached validation on this
 *    branch. An init failure under these stays fatal — the operator's
 *    configuration names the GPU unconditionally.
 * 2. A named GPU API with `auto` (or unset/empty — the same default) starts
 *    DEGRADED (#3296): a remote inference endpoint is exactly the dependency
 *    that goes down for maintenance, and refusing to boot turned a partial
 *    outage (translation down) into a total one (the whole backend
 *    crash-looping). The process starts, translation refuses with a typed
 *    503, and a background re-probe brings the GPU in when it answers.
 * 3. With no GPU API named, the CPU backend is a legitimate outcome and
 *    TRANSLATION_BACKEND decides between the two. `auto` is the bounded
 *    probe: retry the GPU with backoff inside the readiness window, then
 *    fall back to the CPU.
 * 4. Any other value is refused. The refusal is silent about which values
 *    are legal here; the caller owns the message it shows.
 */

// The decision vocabulary. A frozen enum object whose values are plain
// strings, so an outcome reads the same in a log line and in a test
// assertion.
const BACKEND_DECISION = Object.freeze({
  GPU: 'gpu',
  CPU: 'cpu',
  PROBE_GPU_THEN_CPU: 'probe-gpu-then-cpu',
  PROBE_GPU_DEGRADED: 'probe-gpu-degraded',
  INVALID: 'invalid'
});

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
 * @returns {string} One of the BACKEND_DECISION values. BACKEND_DECISION.INVALID
 *   is the refusal: the caller reports it with the value it received.
 */
function decideBackend({ gpuApiConfigured, requestedBackend }) {
  if (gpuApiConfigured) {
    // The knob is normalized the same way the no-GPU branch normalizes it:
    // undefined and empty are `auto`.
    const requested = requestedBackend === undefined || requestedBackend === '' ? 'auto' : requestedBackend;
    // The strict forms keep the pre-#3296 semantics exactly (an init failure
    // is fatal); only `auto` degrades. An invalid value keeps its old shape
    // too — the GPU branch is where it always landed.
    return requested === 'auto' ? BACKEND_DECISION.PROBE_GPU_DEGRADED : BACKEND_DECISION.GPU;
  }

  // Undefined and empty are `auto` (the service's own env default). Only
  // these two forms are normalized: any other value is matched exactly, so
  // `CPU`, `autoo` or null is a refusal rather than a silent guess.
  const requested = requestedBackend === undefined || requestedBackend === '' ? 'auto' : requestedBackend;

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

module.exports = { BACKEND_DECISION, decideBackend };
