// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The retirement marker: `retired(handler)` is the ONE declaration the
// smoke-route gate reads (#2729). What the marker MEANS is proven by the
// gate's own self-test (tests/okf-smoke-routes/check-smoke-routes.sh):
// a retired(...) registration is named retired, a bare 410 is not.

const { retired } = require('../src/host/http/lib/retired-route');

test('retired() refuses a non-handler at wiring time', () => {
  expect(() => retired(undefined)).toThrow(/expected an express handler/);
  expect(() => retired({ not: 'a function' })).toThrow(/expected an express handler/);
});
