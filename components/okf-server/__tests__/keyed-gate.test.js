// The ONE keyed promise-chain gate — contract pins (the one-home rule:
// run-pool / async-job-gate / job-registry). Same-key callers serialize,
// distinct keys run independently, and a rejection never poisons the
// chain for the next caller.
<<<<<<< HEAD
const { withKeyedGate } = require('../services/keyed-gate');
=======
const { withKeyedGate } = require('../src/domain/import/keyed-gate');
>>>>>>> origin/main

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

// #2537 — the hold bound: a wedged fn must not hold its caller forever, but
// breaking the chain would let a second caller overlap still-running work.
// The bound answers the CALLER only; the gate keeps tracking the real work,
// and a work settling after its bound fired is reported, never dropped.
describe('keyed-gate hold-bound contract (#2537)', () => {
  test('the bound answers the CALLER — the gate stays held until the work settles', async () => {
    const gates = new Map();
    const order = [];
    let release;
    const p1 = withKeyedGate(
      gates,
      'k',
      () =>
        new Promise((r) => {
          release = () => {
            order.push('work-end');
            r('done');
          };
        }),
      { holdBoundMs: 20, boundError: () => new Error('BOUND') }
    );
    await expect(p1).rejects.toThrow('BOUND'); // the caller got its answer...
    order.push('caller-answered');
    const p2 = withKeyedGate(gates, 'k', async () => {
      order.push('second-start');
    });
    await new Promise((r) => setTimeout(r, 30));
    // ...but the gate did NOT release: the second caller has not started —
    // the work is still running and the two must never overlap.
    expect(order).toEqual(['caller-answered']);
    release(); // the work settles, late
    await p2;
    expect(order).toEqual(['caller-answered', 'work-end', 'second-start']);
  });

  test('onBound fires once when the bound trips; onLateSettle fires when the work settles after it', async () => {
    const gates = new Map();
    const onBound = jest.fn();
    const onLateSettle = jest.fn();
    let release;
    const p1 = withKeyedGate(
      gates,
      'k',
      () =>
        new Promise((r) => {
          release = r;
        }),
      { holdBoundMs: 15, boundError: () => new Error('B'), onBound, onLateSettle }
    );
    await expect(p1).rejects.toThrow('B');
    expect(onBound).toHaveBeenCalledTimes(1);
    expect(onBound).toHaveBeenCalledWith('k', 15);
    release('x');
    await new Promise((r) => setTimeout(r, 10));
    expect(onLateSettle).toHaveBeenCalledTimes(1);
    expect(onLateSettle.mock.calls[0][0]).toBe('k');
    expect(onLateSettle.mock.calls[0][1]).toBeGreaterThanOrEqual(0);
  });

  test('onLateSettle does NOT fire when the work settles before the bound', async () => {
    const gates = new Map();
    const onLateSettle = jest.fn();
    await expect(withKeyedGate(gates, 'k', async () => 'fast', { holdBoundMs: 5000, onLateSettle })).resolves.toBe(
      'fast'
    );
    expect(onLateSettle).not.toHaveBeenCalled();
  });

  test('the default bound error fires without boundError; a late FAILURE is reported too', async () => {
    const gates = new Map();
    const onLateSettle = jest.fn();
    let release;
    const p1 = withKeyedGate(
      gates,
      'k',
      () =>
        new Promise((_, rej) => {
          release = () => rej(new Error('zombie failed'));
        }),
      { holdBoundMs: 15, onLateSettle } // no boundError — the gate's own rejection
    );
    await expect(p1).rejects.toThrow('keyed gate hold exceeded 15ms');
    release(); // the work settles LATE — and as a FAILURE
    await new Promise((r) => setTimeout(r, 10));
    expect(onLateSettle).toHaveBeenCalledTimes(1); // reported, never silent
    const p2 = withKeyedGate(gates, 'k', async () => 'recovered');
    await expect(p2).resolves.toBe('recovered'); // the chain still runs
  });

  test('a fn returning a NON-THENABLE adopts it — the caller gets the value, the chain runs', async () => {
    const gates = new Map();
    const p1 = withKeyedGate(gates, 'k', () => 42); // not a promise
    await expect(p1).resolves.toBe(42);
    const p2 = withKeyedGate(gates, 'k', async () => 'next');
    await expect(p2).resolves.toBe('next'); // the key did not wedge
  });

  test('a THROWING boundError factory degrades to the plain gate rejection — no uncaughtException', async () => {
    const gates = new Map();
    let release;
    const p1 = withKeyedGate(
      gates,
      'k',
      () =>
        new Promise((r) => {
          release = r;
        }),
      {
        holdBoundMs: 15,
        boundError: () => {
          throw new Error('factory blew up');
        }
      }
    );
    await expect(p1).rejects.toThrow('keyed gate hold exceeded 15ms');
    release('x');
  });

  test('a hold bound above the timer range is clamped — it never inverts into a 1ms bound', async () => {
    const gates = new Map();
    // 99999999999 > 2^31-1: Node clamps the raw delay to 1ms, which would fire
    // the bound on EVERY call — inverting "huge ≈ never" into "always".
    await expect(
      withKeyedGate(
        gates,
        'k',
        async () => {
          await new Promise((r) => setTimeout(r, 5));
          return 'done';
        },
        { holdBoundMs: 99999999999 }
      )
    ).resolves.toBe('done');
  });

  test('a fn that throws SYNCHRONOUSLY releases the chain for the next caller', async () => {
    const gates = new Map();
    const p1 = withKeyedGate(gates, 'k', () => {
      throw new Error('sync boom'); // before any promise exists
    });
    await expect(p1).rejects.toThrow('sync boom');
    const p2 = withKeyedGate(gates, 'k', async () => 'next');
    await expect(p2).resolves.toBe('next'); // the old tail tolerated this; the latch must too
  });

  test('a work that FAILS before the bound fires reports nothing late', async () => {
    const gates = new Map();
    const onLateSettle = jest.fn();
    await expect(
      withKeyedGate(
        gates,
        'k',
        async () => {
          throw new Error('early fail');
        },
        { holdBoundMs: 5000, onLateSettle }
      )
    ).rejects.toThrow('early fail');
    await new Promise((r) => setTimeout(r, 20));
    expect(onLateSettle).not.toHaveBeenCalled(); // boundFired false — nothing is late
    const p3 = withKeyedGate(gates, 'k', async () => 'after');
    await expect(p3).resolves.toBe('after'); // the chain runs through the failure
  });
});
