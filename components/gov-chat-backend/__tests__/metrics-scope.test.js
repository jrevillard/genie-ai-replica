// The meter scope is the backend's IDENTITY for the custom instruments it
// emits: it must carry the same name the OTel resource carries
// (`service.name`), or the backend's instruments and its traces are two
// services and can never be correlated (#2519). On the hexagonal layout the
// meter scope comes from the shared metrics wrapper (it names the meter from
// SERVICE_NAME, defaulting to its own), and the backend's identity is
// declared by the deployments that run it. This test pins the two together.

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn()
  }
}));

const fs = require('fs');
const path = require('path');
const { SERVICE_NAME } = require('../src/host/tracing');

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
  const repoRoot = path.resolve(__dirname, '../../..'); // components/gov-chat-backend/__tests__ -> repo root

  it('declares SERVICE_NAME beside OTEL_SERVICE_NAME on both deployment surfaces', () => {
    const compose = fs.readFileSync(path.join(repoRoot, 'docker-compose.yaml'), 'utf8');
    const chart = fs.readFileSync(path.join(repoRoot, 'charts/genieai-umbrella/values.yaml'), 'utf8');

    // The backend block of each surface names the same identity it already
    // gives the OTel resource.
    expect(compose).toMatch(/- OTEL_SERVICE_NAME=backend\n[\s\S]{0,400}?- SERVICE_NAME=backend/);
    expect(chart).toMatch(/OTEL_SERVICE_NAME: backend\n[\s\S]{0,400}?SERVICE_NAME: backend/);
  });

  it('is read by the shared wrapper from that variable', () => {
    const wrapper = fs.readFileSync(path.join(repoRoot, 'components/shared/lib/metrics.js'), 'utf8');
    expect(wrapper).toMatch(/SERVICE_NAME\s*=\s*process\.env\.SERVICE_NAME/);
    expect(wrapper).toMatch(/getMeter\(\s*SERVICE_NAME\s*,/);
  });

  it('is the backend service name (the identity both channels carry)', () => {
    // The decision, pinned: the Compose block name, which the fluentd
    // driver stamps on the logs and the OTel SDK stamps on the traces and
    // the metrics.
    expect(SERVICE_NAME).toBe('backend');
  });

  it('is the name the OTel RESOURCE carries', () => {
    // A SECOND NET, not the primary observation: the runtime fact is
    // asserted from the booted SDK by `trace-propagation.test.js` (the
    // shared boot probe reports the resource's `service.name`). This
    // source gate stays because it is cheap and fails at the write site:
    // the resource's `service.name` must be the shared constant, or the
    // resource and the meter scope drift apart — the exact defect #2519
    // fixed.
    const source = readSource('../src/host/tracing.js');

    expect(source).toMatch(/^\s*\[ATTR_SERVICE_NAME\]:\s*\bSERVICE_NAME\b/m);
  });

  it('is read from that variable by the meter scope itself', () => {
    // The value alone is not the identity: a meter scope that hard-codes
    // 'backend' would agree with the resource today and drift from it on
    // the next rename. On this layout the meter scope is the shared
    // wrapper's, which reads SERVICE_NAME from the environment.
    const wrapper = fs.readFileSync(path.join(repoRoot, 'components/shared/lib/metrics.js'), 'utf8');
    expect(wrapper).toMatch(/getMeter\(\s*SERVICE_NAME\s*,/);
  });
});
