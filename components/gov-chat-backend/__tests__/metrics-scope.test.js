// The meter scope is the backend's IDENTITY for the custom instruments it
// emits: it must carry the same name the OTel resource carries
// (`service.name` — `backend`, hard-coded in tracing.js, like the Python
// overlay's meter scope carries that tier's resource name). A scope naming
// a different service splits the backend's instruments from its traces, and
// the two can then never be correlated (#2519).

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn()
  }
}));

const { metrics } = require('@opentelemetry/api');
const { getMeter } = require('../metrics');

describe('the backend meter scope', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('carries the resource service.name, not a second name for the same service', () => {
    getMeter();

    expect(metrics.getMeter).toHaveBeenCalledWith('backend', expect.any(String));
  });
});
