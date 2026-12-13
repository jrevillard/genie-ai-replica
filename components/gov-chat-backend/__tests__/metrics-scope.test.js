// The meter scope is the backend's IDENTITY for the custom instruments it
// emits: it must carry the same name the OTel resource carries
// (`service.name`), or the backend's instruments and its traces are two
// services and can never be correlated (#2519). The two read ONE constant
// (tracing.js), and this test pins the value of that constant — the
// decision — and that the scope is that value.

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn()
  }
}));

const { metrics } = require('@opentelemetry/api');
const { getMeter } = require('../metrics');
const { SERVICE_NAME } = require('../tracing');

describe('the backend meter scope', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('carries the resource service.name, not a second name for the same service', () => {
    getMeter();

    expect(metrics.getMeter).toHaveBeenCalledWith(SERVICE_NAME, expect.any(String));
  });

  it('is the backend service name (the identity both channels carry)', () => {
    // The decision, pinned: the Compose block name, which the fluentd
    // driver stamps on the logs and the OTel SDK stamps on the traces and
    // the metrics.
    expect(SERVICE_NAME).toBe('backend');
  });
});
