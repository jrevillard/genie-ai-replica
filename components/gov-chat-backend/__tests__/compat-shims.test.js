// The historical require paths kept for out-of-tree consumers (docs, older
// tests) must resolve to the SAME module instance as their src/ owner: a
// dead-code sweep that deletes a shim breaks those consumers silently.
describe('compatibility shims', () => {
  it('metrics.js is the src/host/metrics module', () => {
    expect(require('../metrics')).toBe(require('../src/host/metrics'));
  });

  it('middleware/metrics-middleware.js is the src/host/http middleware', () => {
    expect(require('../middleware/metrics-middleware')).toBe(require('../src/host/http/middleware/metrics-middleware'));
  });

  it('middleware/errors.js is the src/domain error hierarchy', () => {
    expect(require('../middleware/errors')).toBe(require('../src/domain/errors'));
  });
});
