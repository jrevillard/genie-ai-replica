// The meter scope is the backend's IDENTITY for the custom instruments it
// emits: it must carry the same name the OTel resource carries
// (`service.name`), or the backend's instruments and its traces are two
// services and can never be correlated (#2519). The two read ONE constant
// (tracing.js), and this test pins that constant and the two bindings to
// it.

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn()
  }
}));

const fs = require('fs');
const path = require('path');
const { metrics } = require('@opentelemetry/api');
const { getMeter } = require('../metrics');
const { SERVICE_NAME } = require('../tracing');

/** A source file with its COMMENTS stripped: a commented-out or
 *  trailing-decoy binding is dead code, and dead code must never satisfy
 *  a gate. */
function readSource(relativePath) {
  return fs
    .readFileSync(path.resolve(__dirname, relativePath), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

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

  it('is the name the OTel RESOURCE carries', () => {
    // The resource's attributes are built in the SDK branch of tracing.js,
    // which no in-process test can reach (the file no-ops under
    // NODE_ENV=test). The shared out-of-process boot probe — the backend's
    // own `trace-propagation.test.js` already boots it — reports the
    // propagator, not the resource's attributes; extending it is a change
    // in `components/shared/lib` (another component's). The binding is
    // therefore asserted where it is written: the resource's `service.name`
    // must be the shared constant, or the resource and the meter scope
    // drift apart again — the exact defect #2519 fixed.
    const source = readSource('../tracing.js');

    expect(source).toMatch(/^\s*\[ATTR_SERVICE_NAME\]:\s*\bSERVICE_NAME\b/m);
  });

  it('is read from that constant by the meter scope itself', () => {
    // The value alone is not the identity: a meter scope that hard-codes
    // 'backend' would agree with the resource today and drift from it on
    // the next rename. Both sides must READ the one constant.
    const source = readSource('../metrics.js');

    expect(source).toMatch(/getMeter\(\s*SERVICE_NAME\s*,/);
  });
});
