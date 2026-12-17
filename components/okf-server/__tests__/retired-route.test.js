// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The retirement marker: `retired(handler)` is the ONE declaration the
// smoke-route gate reads (#2729). The wrapper must not change the answer.

const { retired } = require('../lib/retired-route');

test('retired() is the registration marker: it returns the handler itself', () => {
  const handler = (req, res) => res.status(410).end();
  expect(retired(handler)).toBe(handler);
});

test('retired() refuses a non-handler at wiring time', () => {
  expect(() => retired(undefined)).toThrow(/expected an express handler/);
  expect(() => retired({ not: 'a function' })).toThrow(/expected an express handler/);
});
