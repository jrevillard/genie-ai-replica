// Copyright (C) 2026 International Telecommunication Union (ITU)
// SPDX-License-Identifier: Apache-2.0
//
// The llm-window DOMAIN factory (#1205/#1588) — the three-tier ladder over
// INJECTED sources. No jest.mock: the probe, the env, the TTL parser and
// the logger are plain fakes handed to createLlmWindowService, so the seam
// proves the ladder itself (the shim composes it with the real bits).

const { createLlmWindowService, WINDOW_SOURCES } = require('../../src/domain/model-config/llm-window-service');

function makeSvc(over = {}) {
  const calls = { probe: 0, info: [], warn: [] };
  const svc = createLlmWindowService({
    getServedWindow: over.getServedWindow || (async () => ({ window: 65536 })),
    deploymentVllmBase: over.deploymentVllmBase || (() => 'http://vllm:8000'),
    credentialForBase: over.credentialForBase || (() => undefined),
    coerceWindow:
      over.coerceWindow ||
      ((v) => {
        const n = parseInt(v, 10);
        return Number.isInteger(n) && n > 0 && n <= 2097152 ? n : null;
      }),
    ttlSeconds: over.ttlSeconds || (() => 60),
    logger: {
      info: (...a) => calls.info.push(a),
      warn: (...a) => calls.warn.push(a)
    },
    env: over.env || {},
    ...over
  });
  return { svc, calls };
}

describe('llm-window domain — the three tiers', () => {
  test("tier 1: the operator's statement wins and costs NO request", async () => {
    const probe = jest.fn(async () => ({ window: 65536 }));
    const { svc, calls } = makeSvc({ env: { DATAPREP_MAX_MODEL_LEN: '8192' }, getServedWindow: probe });
    const resolved = await svc.resolveWindow();
    expect(resolved.window).toBe(8192);
    expect(resolved.source).toBe(WINDOW_SOURCES.OPERATOR_STATED);
    expect(probe).not.toHaveBeenCalled();
    expect(calls.info[0][0]).toBe('ceiling.window.overridden');
    expect(calls.info[0][1]).toEqual(expect.objectContaining({ window_tokens: 8192 }));
  });

  test('tier 2: the probe answers — discovered; a stale answer serves stale', async () => {
    const { svc, calls } = makeSvc({ getServedWindow: async () => ({ window: 4096 }) });
    const resolved = await svc.resolveWindow();
    expect(resolved.source).toBe(WINDOW_SOURCES.DISCOVERED);
    expect(calls.info[0][0]).toBe('ceiling.window.discovered');

    const stale = makeSvc({ getServedWindow: async () => ({ window: 4096, stale: true }) });
    const r2 = await stale.svc.resolveWindow();
    expect(r2.source).toBe(WINDOW_SOURCES.STALE);
    expect(stale.calls.warn[0][0]).toBe('ceiling.window.stale');
  });

  test('tier 3: no base configured — unknown, no request', async () => {
    const probe = jest.fn(async () => ({ window: 65536 }));
    const { svc, calls } = makeSvc({ deploymentVllmBase: () => null, getServedWindow: probe });
    const resolved = await svc.resolveWindow();
    expect(resolved).toEqual({ window: null, source: WINDOW_SOURCES.UNKNOWN, error: null });
    expect(probe).not.toHaveBeenCalled();
    // A cold state answering unknown is NOT a state change — no log.
    expect(calls.warn).toHaveLength(0);
    // A KNOWN window decaying to unknown IS — the unavailable warn fires once.
    svc.__setWindowForTesting(65536, WINDOW_SOURCES.DISCOVERED);
    await svc.resolveWindow();
    expect(calls.warn).toHaveLength(1);
    expect(calls.warn[0][0]).toBe('ceiling.window.unavailable');
  });

  test('tier 3: the probe fails — unknown, never throws', async () => {
    const boom = new Error('endpoint down');
    const { svc, calls } = makeSvc({
      getServedWindow: async () => {
        throw boom;
      }
    });
    svc.__setWindowForTesting(65536, WINDOW_SOURCES.DISCOVERED); // a known state decays
    const resolved = await svc.resolveWindow();
    expect(resolved.window).toBeNull();
    expect(resolved.source).toBe(WINDOW_SOURCES.UNKNOWN);
    expect(resolved.error).toBe(boom);
    expect(calls.warn[0][0]).toBe('ceiling.window.unavailable');
    expect(calls.warn[0][1].error).toBe('endpoint down');
  });

  test('a probe answering null stays unknown', async () => {
    const { svc } = makeSvc({ getServedWindow: async () => ({ window: null, error: new Error('no field') }) });
    const resolved = await svc.resolveWindow();
    expect(resolved.source).toBe(WINDOW_SOURCES.UNKNOWN);
    expect(resolved.error.message).toBe('no field');
  });
});

describe('llm-window domain — the synchronous view + state logging', () => {
  test('currentWindow reads the last-resolved state; the statement is read live', async () => {
    const env = {};
    const { svc } = makeSvc({ env });
    expect(svc.currentWindow()).toEqual({ window: null, source: WINDOW_SOURCES.UNKNOWN });
    await svc.resolveWindow(); // discovered 65536
    expect(svc.currentWindow()).toEqual({ window: 65536, source: WINDOW_SOURCES.DISCOVERED });
    env.DATAPREP_MAX_MODEL_LEN = '4096'; // live statement beats the state
    expect(svc.currentWindow().window).toBe(4096);
    expect(svc.currentWindow().source).toBe(WINDOW_SOURCES.OPERATOR_STATED);
  });

  test('a state change logs once, not once per poll', async () => {
    const { svc, calls } = makeSvc();
    await svc.resolveWindow();
    await svc.resolveWindow();
    await svc.resolveWindow();
    const discovered = calls.info.filter((c) => c[0] === 'ceiling.window.discovered');
    expect(discovered).toHaveLength(1);
  });

  test('reset + set hooks drive the ladder tests without a network', () => {
    const { svc } = makeSvc();
    svc.__setWindowForTesting(2048, WINDOW_SOURCES.DISCOVERED);
    expect(svc.currentWindow()).toEqual({ window: 2048, source: WINDOW_SOURCES.DISCOVERED });
    svc._resetForTesting();
    expect(svc.currentWindow()).toEqual({ window: null, source: WINDOW_SOURCES.UNKNOWN });
    svc.__setWindowForTesting(); // undefined window normalizes to null
    expect(svc.currentWindow().window).toBeNull();
  });
});

describe('llm-window domain — the refresh lifecycle', () => {
  test('the cadence is the injected TTL parser; the floor is the house default', () => {
    const { svc } = makeSvc({ ttlSeconds: () => 300 });
    expect(svc.refreshIntervalMs()).toBe(300000);
    const zero = makeSvc({ ttlSeconds: () => 0 });
    expect(zero.svc.refreshIntervalMs()).toBe(60000);
  });

  test('startWindowRefresh resolves ready and stop() clears the timer', async () => {
    const { svc } = makeSvc({ env: { DATAPREP_MAX_MODEL_LEN: '16384' } });
    const refresh = svc.startWindowRefresh();
    const resolved = await refresh.ready;
    expect(resolved.window).toBe(16384);
    expect(typeof refresh.stop).toBe('function');
    refresh.stop();
  });

  test('a stated window stops the refresh on the first TICK (not the first resolve)', async () => {
    jest.useFakeTimers();
    try {
      const clearSpy = jest.spyOn(global, 'clearInterval');
      const { svc } = makeSvc({ env: { DATAPREP_MAX_MODEL_LEN: '16384' } });
      const refresh = svc.startWindowRefresh();
      await refresh.ready;
      expect(clearSpy).not.toHaveBeenCalled();
      jest.advanceTimersByTime(svc.refreshIntervalMs());
      await Promise.resolve();
      await Promise.resolve();
      expect(clearSpy).toHaveBeenCalled();
      clearSpy.mockRestore();
      refresh.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  test('an unstated window keeps ticking; a throwing resolve never escapes', async () => {
    jest.useFakeTimers();
    try {
      const clearSpy = jest.spyOn(global, 'clearInterval');
      const { svc } = makeSvc({
        getServedWindow: async () => {
          throw new Error('down');
        }
      });
      const refresh = svc.startWindowRefresh();
      await refresh.ready;
      jest.advanceTimersByTime(svc.refreshIntervalMs());
      await Promise.resolve();
      await Promise.resolve();
      expect(clearSpy).not.toHaveBeenCalled(); // unknown keeps polling
      clearSpy.mockRestore();
      refresh.stop();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('llm-window domain — the WINDOW_SOURCES vocabulary', () => {
  test('the four sources are stable (the ceiling ladder switches on them)', () => {
    expect(WINDOW_SOURCES).toEqual({
      OPERATOR_STATED: 'operator-stated',
      DISCOVERED: 'discovered',
      STALE: 'stale',
      UNKNOWN: 'unknown'
    });
  });
});
