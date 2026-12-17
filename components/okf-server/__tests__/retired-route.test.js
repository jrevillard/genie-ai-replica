// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
// The retirement marker: `retired(handler)` is the ONE declaration the
// smoke-route gate reads (#2729). The wrapper must not change the answer.

const { retired } = require('../lib/retired-route');

test('retired() marks the middleware it returns', () => {
  const marked = retired((req, res) => res.status(410).end());
  expect(marked.retired).toBe(true);
});

test('retired() keeps the handler behaviour: the 410 answer is unchanged', async () => {
  const handler = jest.fn(async (req, res) => {
    res.status(410).json({ error: 'ROUTE_RETIRED' });
    return 'handler-result';
  });
  const marked = retired(handler);
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const returned = await marked({ params: {} }, res, jest.fn());
  expect(handler).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(410);
  expect(res.json).toHaveBeenCalledWith({ error: 'ROUTE_RETIRED' });
  // The wrapper returns what the handler returned: a fire-and-forget
  // wrapper would resolve undefined here and hide a lost async completion.
  expect(returned).toBe('handler-result');
});

test('retired() refuses a non-handler at wiring time', () => {
  expect(() => retired(undefined)).toThrow(/expected an express handler/);
  expect(() => retired({ not: 'a function' })).toThrow(/expected an express handler/);
});
