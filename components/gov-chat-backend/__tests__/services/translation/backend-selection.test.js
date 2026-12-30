// The backend-selection policy as a pure decision: every input class of
// decideBackend. The service's interpretation of each outcome (constructing,
// initialising, probing) is covered by __tests__/services/translation-service.
const { BACKEND_DECISION, decideBackend } = require('../../../src/domain/translation/backend-selection');

describe('decideBackend', () => {
  describe('a configured GPU API (#3296)', () => {
    // An EXPLICIT gpu request and an explicit cpu request under a named GPU
    // API keep today's strict GPU semantics (the deployment named a GPU; the
    // knob never downgraded it). The change is `auto` (and unset/empty): a
    // configured GPU API that is unreachable must not take the whole BFF
    // down — the process starts degraded and a background re-probe picks the
    // GPU up when it answers. An invalid value keeps today's shape too (the
    // knob never survives the configured branch to be validated).
    it('keeps the strict GPU for an explicit gpu request', () => {
      expect(decideBackend({ gpuApiConfigured: true, requestedBackend: 'gpu' })).toBe(BACKEND_DECISION.GPU);
    });

    it.each(['cpu', 'invalid', null])(
      'keeps the strict GPU for requestedBackend=%p when a GPU API is configured',
      (requestedBackend) => {
        expect(decideBackend({ gpuApiConfigured: true, requestedBackend })).toBe(BACKEND_DECISION.GPU);
      }
    );

    it.each(['auto', undefined, ''])(
      'starts DEGRADED for requestedBackend=%p when a GPU API is configured',
      (requestedBackend) => {
        expect(decideBackend({ gpuApiConfigured: true, requestedBackend })).toBe(BACKEND_DECISION.PROBE_GPU_DEGRADED);
      }
    );
  });

  describe('no GPU API configured: the knob decides', () => {
    const decide = (requestedBackend) => decideBackend({ gpuApiConfigured: false, requestedBackend });

    it('honours an explicit cpu request', () => {
      expect(decide('cpu')).toBe(BACKEND_DECISION.CPU);
    });

    it('honours an explicit gpu request', () => {
      expect(decide('gpu')).toBe(BACKEND_DECISION.GPU);
    });

    it('probes the GPU then falls back to the CPU in auto mode', () => {
      expect(decide('auto')).toBe(BACKEND_DECISION.PROBE_GPU_THEN_CPU);
    });

    it.each([undefined, ''])('treats %p as auto (the service env default)', (requestedBackend) => {
      expect(decide(requestedBackend)).toBe(BACKEND_DECISION.PROBE_GPU_THEN_CPU);
    });
  });

  describe('invalid values are refused', () => {
    // Exact match only: case and spelling variants are not guessed. null is
    // not an empty form: it is refused, not read as `auto`.
    it.each(['invalid', 'CPU', 'GPU', 'Auto', 'autoo', ' cpu', 'cpu ', null])(
      'refuses requestedBackend=%p',
      (requestedBackend) => {
        expect(decideBackend({ gpuApiConfigured: false, requestedBackend })).toBe(BACKEND_DECISION.INVALID);
      }
    );
  });
});
