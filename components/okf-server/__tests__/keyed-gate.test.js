// The ONE keyed promise-chain gate — contract pins (the one-home rule:
// run-pool / async-job-gate / job-registry). Same-key callers serialize,
// distinct keys run independently, and a rejection never poisons the
// chain for the next caller.
const { withKeyedGate } = require('../services/keyed-gate');

describe('keyed-gate (withKeyedGate — the one-home promise-chain mutex)', () => {
  test('same key: the second caller runs only after the first settles', async () => {
    const gates = new Map();
    const order = [];
    const p1 = withKeyedGate(gates, 'k', async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 20));
      order.push('a-end');
      return 1;
    });
    const p2 = withKeyedGate(gates, 'k', async () => {
      order.push('b-start');
      return 2;
    });
    expect(await Promise.all([p1, p2])).toEqual([1, 2]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start']);
  });

  test('distinct keys run independently (no cross-key chaining)', async () => {
    const gates = new Map();
    const order = [];
    const p1 = withKeyedGate(gates, 'a', async () => {
      order.push('a-start');
      await new Promise((r) => setTimeout(r, 30));
      order.push('a-end');
    });
    const p2 = withKeyedGate(gates, 'b', async () => {
      order.push('b-start');
    });
    await Promise.all([p1, p2]);
    expect(order.indexOf('b-start')).toBeLessThan(order.indexOf('a-end'));
  });

  test('a rejection does NOT poison the chain — the next caller still runs', async () => {
    const gates = new Map();
    const boom = new Error('first caller failed');
    const p1 = withKeyedGate(gates, 'k', async () => {
      throw boom;
    });
    await expect(p1).rejects.toBe(boom);
    const p2 = withKeyedGate(gates, 'k', async () => 'recovered');
    await expect(p2).resolves.toBe('recovered');
  });

  test("the caller's own promise carries its own outcome (not the chain's)", async () => {
    const gates = new Map();
    await expect(withKeyedGate(gates, 'k', async () => 42)).resolves.toBe(42);
  });
});
