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
});
