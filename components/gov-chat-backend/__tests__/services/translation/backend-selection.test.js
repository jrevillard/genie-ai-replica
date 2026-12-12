// The backend-selection policy as a pure decision: every input class of
// decideBackend. The service's interpretation of each outcome (constructing,
// initialising, probing) is covered by __tests__/services/translation-service.
const { BACKEND_DECISION, decideBackend } = require('../../../src/domain/translation/backend-selection');

describe('decideBackend', () => {
  describe('a configured GPU API is mandatory', () => {
    // Whatever the knob says — including a value that would otherwise be
    // refused — a deployment that NAMED a GPU API gets it.
    it.each(['cpu', 'gpu', 'auto', undefined, '', 'invalid'])(
      'selects the GPU for requestedBackend=%p when a GPU API is configured',
      (requestedBackend) => {
        expect(decideBackend({ gpuApiConfigured: true, requestedBackend })).toBe(BACKEND_DECISION.GPU);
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

    it('is called with no argument at all', () => {
      expect(decideBackend()).toBe(BACKEND_DECISION.PROBE_GPU_THEN_CPU);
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
