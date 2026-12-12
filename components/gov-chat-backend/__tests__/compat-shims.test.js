// The historical require paths (the root shims and the middleware/
// re-exports) were RETIRED once every consumer pointed at its src/ owner.
// This suite pins the retirement: a shim re-appearing at an old path means a
// consumer was left behind (or a migration was reverted) silently. It also
// checks the src/ owners the shims used to forward to are still in place, so
// retirement removed the alias and not the target.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const RETIRED = [
  'config.js',
  'index.js',
  'metrics.js',
  'tracing.js',
  'tracing-db.js',
  'middleware/errors.js',
  'middleware/metrics-middleware.js'
];

const OWNERS = [
  'src/host/main.js',
  'src/host/config.js',
  'src/host/metrics.js',
  'src/host/tracing.js',
  'src/adapters/arangodb/tracing.js',
  'src/domain/errors.js',
  'src/host/http/middleware/metrics-middleware.js'
];

describe('retired compatibility shims', () => {
  it.each(RETIRED)('%s no longer exists at the component root', (rel) => {
    expect(fs.existsSync(path.join(ROOT, rel))).toBe(false);
  });

  it.each(OWNERS)('%s (the real owner) still exists', (rel) => {
    expect(fs.existsSync(path.join(ROOT, rel))).toBe(true);
  });
});
